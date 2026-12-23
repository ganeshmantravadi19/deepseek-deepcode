/**
 * Built-in cloud tools (AWS / Azure / GCP):
 *   cloud_guide — local curated reference & CLI cheat-sheets per provider
 *   cloud_cli   — run the local aws / az / gcloud CLI with an argument array
 *                 (no shell; asks for approval first)
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { ToolError, type ToolDef } from './types.ts';

type Provider = 'aws' | 'azure' | 'gcp';
const PROVIDERS: Provider[] = ['aws', 'azure', 'gcp'];
const BIN: Record<Provider, string> = { aws: 'aws', azure: 'az', gcp: 'gcloud' };

const TOPICS: Record<Provider, Record<string, { title: string; body: string }>> = {
  aws: {
    overview: {
      title: 'AWS overview',
      body: `Core building blocks: IAM (users, roles, policies), VPC (subnets, security groups), EC2 / ECS / EKS / Lambda (compute), S3 / EBS / EFS (storage), RDS / DynamoDB (data), SQS / SNS / EventBridge (messaging), CloudWatch (logs/metrics/alarms), CloudFormation / CDK (IaC), Route 53 / CloudFront (edge).
Regions and accounts: every call targets a region (us-east-1, eu-west-1, ...) and credentials identify an account. Use separate accounts per environment (Organizations + SSO) rather than one account with many IAM users.
Safety: never use root credentials for API calls; prefer short-lived STS credentials via IAM Identity Center (SSO) or roles; enable CloudTrail, MFA, and S3 Block Public Access.`,
    },
    auth: {
      title: 'AWS authentication & profiles',
      body: `CLI profile: aws configure --profile dev (access key, secret, default region) or aws configure sso --profile dev → aws sso login --profile dev. Select with --profile dev or export AWS_PROFILE=dev AWS_REGION=eu-west-1. Check identity with: aws sts get-caller-identity.
Credential chain: env vars (AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, AWS_SESSION_TOKEN) → profile/config files (~/.aws/credentials, ~/.aws/config) → SSO cache → container/EC2/ECS/Lambda role credentials. Prefer roles over long-lived keys; role assumption via source_profile + role_arn in ~/.aws/config or --role-arn.
In code: AWS SDK v3 default credential provider chain (same sources). Never commit keys; use .env/secret manager and rotate leaked keys immediately.`,
    },
    cli: {
      title: 'AWS CLI cheat-sheet',
      body: `Identity: aws sts get-caller-identity
S3: aws s3 ls s3://bucket/prefix/ · aws s3 cp local.txt s3://bucket/ · aws s3 sync ./dir s3://bucket/dir --delete · aws s3 presign s3://bucket/key --expires-in 3600
EC2: aws ec2 describe-instances --filters Name=instance-state-name,Values=running --query "Reservations[].Instances[].{id:InstanceId,type:InstanceType,ip:PrivateIpAddress}" --output table
Lambda: aws lambda list-functions --query "Functions[].FunctionName" ; aws lambda invoke --function-name MYFN --payload '{"x":1}' out.json && cat out.json
ECS/EKS: aws ecs list-services --cluster NAME ; aws eks update-kubeconfig --name CLUSTER --region REGION
Logs: aws logs tail /aws/lambda/MYFN --follow --since 10m
Efficiency: --query (JMESPath), --output json|table|text, --max-items/--starting-token for pagination, --no-cli-pager, --region, --profile. For cost: aws ce get-cost-and-usage --time-period Start=2026-01-01,End=2026-02-01 --granularity MONTHLY --metrics UnblendedCost --group-by Type=DIMENSION,Key=SERVICE.`,
    },
    compute: {
      title: 'AWS compute (EC2, ECS, EKS, Lambda)',
      body: `EC2: AMIs, instance types, security groups (least-privilege ingress), key pairs / SSM Session Manager instead of SSH where possible, IAM instance profiles. Describe: aws ec2 describe-instances; start/stop: aws ec2 start-instances --instance-ids i-...
ECS (Fargate/EC2): clusters, task definitions (CPU/memory, container image, env, secrets from Secrets Manager), services, load balancer target groups. aws ecs describe-services --cluster C --services S ; aws ecs update-service --cluster C --service S --force-new-deployment.
EKS: managed Kubernetes; aws eks update-kubeconfig then kubectl; node groups / Fargate profiles; IRSA for pod IAM roles.
Lambda: handler, runtime, memory (CPU scales with memory), timeout ≤ 15 min, ephemeral /tmp, environment variables (encrypted with KMS), layers, reserved/provisioned concurrency, IAM execution role, triggers (API Gateway, S3, EventBridge, SQS). Code: aws lambda update-function-code --function-name F --zip-file fileb://fn.zip.`,
    },
    storage: {
      title: 'AWS storage (S3, EBS, EFS)',
      body: `S3: buckets are globally named; objects keyed by path; strong read-after-write consistency. Block Public Access + bucket policies with explicit principals; default encryption (SSE-S3 or SSE-KMS); versioning; lifecycle rules to transition/expire; presigned URLs for temporary access; S3 event notifications; Access Points for shared datasets.
Commands: aws s3 ls s3://b/ ; aws s3 cp file s3://b/key ; aws s3 sync dir s3://b/dir ; aws s3 rm s3://b/key ; aws s3api get-bucket-policy --bucket b ; aws s3api put-public-access-block ...
EBS: block volumes attached to EC2 (gp3 general purpose, io2 high IOPS), snapshots (incremental, region-scoped, copy to other regions), encryption with KMS.
EFS: shared POSIX file system for Linux workloads (multi-AZ), EFS access points.
Cost/security checks: S3 Storage Lens / Inventory, CloudTrail data events for object-level audit, bucket policy "Principal": "*" is a red flag unless restricted by conditions.`,
    },
    serverless: {
      title: 'AWS serverless & integration',
      body: `Lambda + API Gateway (HTTP/REST/WebSocket APIs) + DynamoDB (single-table or access-pattern design, on-demand capacity) is the classic stack; AWS SAM (template.yaml + sam build/deploy) or AWS CDK for deployment; Serverless Framework also common.
Async & events: SQS (standard vs FIFO, DLQ, visibility timeout, idempotent consumers), SNS (fan-out), EventBridge (rules, schedules, event buses), Step Functions (state machines for multi-step workflows with retries/catch), Kinesis (streams), AppSync (GraphQL).
Best practices: small single-purpose functions, idempotency keys, DLQs + alarms, structured JSON logs, X-Ray/OpenTelemetry tracing, least-privilege execution roles, secrets from Secrets Manager/SSM Parameter Store (not env literals where avoidable), keep cold starts low (smaller bundles, provisioned concurrency when needed), local test with sam local invoke / unit tests with mocked SDK clients.`,
    },
    iam: {
      title: 'AWS IAM',
      body: `Identities: root user (lock away, MFA only, no access keys), IAM users (avoid for humans; use Identity Center/SSO), IAM roles (assumed by services, EC2 instances, Lambda, federated users via OIDC/SAML), groups. Policies: identity-based (attached to users/roles/groups) vs resource-based (S3 bucket policy, KMS key policy, SQS queue policy). Evaluation: explicit Deny > explicit Allow > implicit Deny; permissions boundaries cap maximum permissions; SCPs restrict in Organizations.
Least privilege: start from CloudTrail / IAM Access Analyzer findings, grant specific actions on specific resource ARNs (not "*"), use conditions (aws:PrincipalTag, aws:SourceAccount, aws:SourceArn for cross-account/service confused-deputy protection). Tools: IAM Access Analyzer (policy generation, unused access findings), aws iam simulate-principal-policy, last-accessed data.
Commands: aws iam get-user ; aws iam list-attached-role-policies --role-name R ; aws iam list-roles --query "Roles[].RoleName" ; aws sts assume-role --role-arn arn:aws:iam::123:role/R --role-session-name s.`,
    },
    logs: {
      title: 'AWS observability (CloudWatch, CloudTrail, X-Ray)',
      body: `CloudWatch Logs: log groups per service (/aws/lambda/FN, /aws/ecs/SERVICE, /aws/rds/...), log streams, retention (set it — default never expires), metric filters, alarms (SNS/PagerDuty actions). Tail: aws logs tail GROUP --follow --since 30m --filter-pattern "ERROR".
Logs Insights query: aws logs start-query --log-group-name G --start-time <epoch> --end-time <epoch> --query-string 'fields @timestamp, @message, @requestId | filter @message like /ERROR/ | sort @timestamp desc | limit 50' → aws logs get-query-results --query-id ID. Syntax: fields, filter, parse (regex/grok), stats count() by bin(5m), sort, limit.
CloudTrail: API audit events (management events on by default per trail; enable data events for S3/Lambda when needed) → S3 + CloudWatch Logs. X-Ray: traces, service map, annotations. CloudWatch Metrics: custom metrics, dashboards; Container Insights / Lambda Insights.`,
    },
    iac: {
      title: 'AWS infrastructure as code',
      body: `CloudFormation: declarative YAML/JSON templates; stacks and change sets; aws cloudformation deploy --template-file template.yaml --stack-name STACK --capabilities CAPABILITY_IAM --parameter-overrides Key=Value; aws cloudformation describe-stack-events --stack-name STACK (for failures); exports/imports for cross-stack values; drift detection (aws cloudformation detect-stack-drift). SAM extends CFN for serverless with sam deploy.
AWS CDK: define infrastructure in TypeScript/Python; cdk bootstrap, cdk synth, cdk diff, cdk deploy, cdk destroy; constructs & L2/L3 abstractions; outputs via CfnOutput; tests with cdk-nag / assertions.
Terraform (AWS provider) also common: terraform init/plan/apply; remote state in S3 + DynamoDB lock; modules per environment. Principles: everything in version control, no console changes in production (or import them), least-privilege deployment roles, tagging standards for cost allocation, secrets via SSM/Secrets Manager references, stack outputs and parameter files per environment.`,
    },
  },
  azure: {
    overview: {
      title: 'Azure overview',
      body: `Core building blocks: Entra ID (identity & RBAC), subscriptions and resource groups, VNet (subnets, NSGs), Azure compute (VMs, AKS, App Service, Container Apps, Functions), storage (Blob/Files/Queues/Tables), databases (Azure SQL, Cosmos DB, PostgreSQL), messaging (Service Bus, Event Grid, Event Hubs), Azure Monitor (logs, metrics, alerts), Key Vault, Bicep / ARM / Terraform (IaC), Front Door / Application Gateway (edge).
Resource hierarchy: management groups → subscriptions → resource groups → resources; every resource has a resource ID. Use one subscription or resource group per environment and tag resources for cost/ownership.
Safety: use Entra ID identities with RBAC (not shared keys where avoidable), Managed Identities for service-to-service auth, Key Vault for secrets, Defender for Cloud for posture findings.`,
    },
    auth: {
      title: 'Azure authentication',
      body: `CLI: az login (browser/device code) → az account show → az account set --subscription <id-or-name>. Service principal: az ad sp create-for-rbac --name NAME --role Reader --scopes /subscriptions/SUB (returns appId, tenant, password) → az login --service-principal -u APP_ID -p CLIENT_SECRET --tenant TENANT. Managed identity in Azure-hosted apps: az login --identity (on the VM/container) or in SDKs via ManagedIdentityCredential.
In code: DefaultAzureCredential (Azure SDKs) tries env vars (AZURE_TENANT_ID, AZURE_CLIENT_ID, AZURE_CLIENT_SECRET), managed identity, CLI, etc. OAuth scopes end with /.default. Profiles with Azure CLI: az config set defaults.group=RG defaults.location=... ; -o table|json|tsv; --query uses JMESPath.
Security: prefer federated credentials (workload identity federation) over client secrets in CI; store secrets in Key Vault; least-privilege custom roles; enable PIM for privileged roles.`,
    },
    cli: {
      title: 'Azure CLI cheat-sheet',
      body: `Account: az account show -o table ; az account list -o table ; az group list -o table ; az group create -n RG -l westeurope
VMs: az vm list -d -o table ; az vm show -g RG -n VM -d ; az vm list-ip-addresses -g RG -n VM
AKS: az aks list -o table ; az aks get-credentials -g RG -n CLUSTER ; kubectl get pods -A
Web/Functions/Containers: az webapp list -o table ; az functionapp list -o table ; az containerapp list -o table
Storage: az storage account list -o table ; az storage container list --account-name SA --auth-mode login ; az storage blob list -c CONTAINER --account-name SA --auth-mode login -o table
Query/output: -o table|json|tsv|yaml; --query "[].{name:name,location:location}"; --only-show-errors; global --subscription.`,
    },
    compute: {
      title: 'Azure compute (VMs, AKS, App Service, Container Apps, Functions)',
      body: `VMs: sizes (B/D/E/F series), managed disks, availability zones/sets, VM Scale Sets (autoscale), SSH keys, NSG rules per subnet/NIC, Bastion/Just-In-Time instead of public RDP/SSH. az vm list -d -o table.
AKS: managed Kubernetes — node pools, system vs user pools, autoscaling (HPA + cluster autoscaler), Workload Identity for pods, Azure CNI, private clusters; az aks get-credentials.
App Service (PaaS web apps): plans (SKU tiers), deployment slots (staging swap), managed identity to Key Vault, VNet integration, scale-out rules.
Container Apps (serverless containers on K8s): revisions, traffic splitting, KEDA scaling, Dapr optional.
Functions: consumption / premium / dedicated plans, bindings & triggers (HTTP, Timer, Blob, Queue, Service Bus, Event Grid, Cosmos DB), Durable Functions for workflows, consumption cold starts, managed identity connections.`,
    },
    storage: {
      title: 'Azure storage (Blob, Files, Queues, Tables)',
      body: `Storage account: type general-purpose v2; redundancy LRS / ZRS / GRS / GZRS; access tiers Hot / Cool / Cold / Archive (per blob); lifecycle management policies; versioning & soft delete; encryption at rest (Microsoft-managed or customer-managed keys in Key Vault).
Auth: prefer Entra ID RBAC data roles (Storage Blob Data Reader/Contributor) with --auth-mode login over account keys; use SAS tokens (user delegation SAS preferred) and Stored Access Policies for time-limited access; disable shared key access if you can; private endpoints + firewall.
Blob: containers and blobs; az storage blob upload --account-name SA -c C -f file --name key --auth-mode login ; az storage blob download ... ; azcopy for fast bulk copy (azcopy copy 'src' 'https://sa.blob.core.windows.net/c/dest?SAS' --recursive); static website hosting via $web container.
Files: SMB/NFS shares (Azure Files); Queues: simple messages for decoupling; Tables: NoSQL key-value (or use Cosmos DB Table API).`,
    },
    serverless: {
      title: 'Azure serverless & messaging',
      body: `Azure Functions + Event Grid + Service Bus + Logic Apps cover most event-driven designs; Container Apps for containerised APIs and jobs; Azure Durable Functions for stateful orchestrations (function chaining, fan-out/fan-in, human interaction, monitors); Azure Logic Apps for low-code connectors.
Messaging: Service Bus queues/topics (sessions, dead-letter queues, duplicate detection — at-least-once delivery, design idempotent consumers); Event Grid (reactive event routing from Azure resources); Event Hubs (high-throughput streaming).
Best practice: one function per responsibility, managed identity + Key Vault references instead of secrets in app settings, Application Insights for telemetry, retries + DLQ handling, idempotency keys, connection pooling outside handlers (Node/JS), use Flex Consumption / Premium to avoid cold-start pain.`,
    },
    iam: {
      title: 'Azure RBAC & Entra ID',
      body: `RBAC: security principal (user, group, service principal, managed identity) + role definition + scope (management group, subscription, resource group, resource). Built-in roles: Reader, Contributor, Owner, User Access Administrator + service-specific roles (e.g. Storage Blob Data Reader, Key Vault Secrets User, Log Analytics Reader). Assignments are additive; Deny assignments (from Blueprints/Deployment Stacks) override allow.
Least privilege: custom roles (JSON with Actions, NotActions, DataActions, AssignableScopes) when built-ins are too broad; scope to resource group/resource not subscription; use PIM for just-in-time Owner/Contributor; access reviews for groups.
Managed identities: system-assigned (lifecycle tied to resource) vs user-assigned (shared across resources); assign RBAC roles to the identity instead of handling credentials.
Commands: az role assignment list --assignee <objectId or upn> --all -o table ; az role definition list --name "Storage Blob Data Reader" ; az ad sp list --display-name NAME -o table. Conditional Access + MFA for humans; workload identity federation for CI → Azure.`,
    },
    logs: {
      title: 'Azure Monitor & Log Analytics',
      body: `Azure Monitor: metrics (platform metrics, near real time), activity log (control-plane changes), logs (Log Analytics workspaces, KQL), alerts (metric alert rules, log search alerts, action groups), Application Insights (requests, dependencies, exceptions, traces).
KQL examples: AzureDiagnostics | where Category == "SQLSecurityAuditEvents" | take 20 ; ContainerAppConsoleLogs_CL | where Log_s has "ERROR" | order by TimeGenerated desc | take 50 ; AppRequests | where Success == false | summarize count() by Name, bin(TimeGenerated, 5m).
CLI: az monitor log-analytics query -w <workspace-guid> --analytics-query "Heartbeat | summarize count() by Computer | take 10" -o table ; az monitor activity-log list --resource-group RG -o table ; az monitor app-insights query -g RG --app APP --analytics-query "requests | take 5".
Set log retention/exports deliberately (cost), route to Event Hub/SIEM for security logs, use diagnostic settings on every important resource to send logs/metrics to the workspace.`,
    },
    iac: {
      title: 'Azure infrastructure as code (Bicep, ARM, Terraform)',
      body: `Bicep (recommended, compiles to ARM): az bicep install; az bicep build main.bicep; az deployment group create -g RG -f main.bicep -p params.bicep (or --parameters @params.json); az deployment group show -n NAME -g RG. Use modules, parameters with @description/@secure() for secrets, outputs, what-if previews: az deployment group what-if -g RG -f main.bicep. Scopes: resource group, subscription, management group, tenant.
ARM JSON templates (same engine, verbose). Terraform (azurerm provider) also common: remote state in Azure Storage (backend azurerm), plan/apply, workspaces/modules per environment. Deployment Stacks for deny + delete protection.
Principles: every environment via code, Key Vault references for secrets, managed identities in templates, tags (environment, owner, costCenter), naming conventions, CI/CD with OIDC federated credentials (no stored client secrets), what-if/plan review before apply.`,
    },
  },
  gcp: {
    overview: {
      title: 'GCP overview',
      body: `Resource hierarchy: organization → folders → projects → resources. Most APIs are project-scoped; project number and project id are different identifiers. Core services: IAM, VPC (global networks, subnets regional, firewall rules), Compute Engine (VMs), GKE (Kubernetes), Cloud Run (serverless containers), Cloud Functions, Cloud Storage (GCS), Firestore/BigQuery/Cloud SQL/Spanner (data), Pub/Sub (messaging), Cloud Logging/Monitoring (ops), Terraform / Config Controller (IaC), Cloud Armor / Load Balancing / Cloud CDN (edge).
Safety: least-privilege IAM at project/folder level, organization policies (e.g. disable service account key creation), VPC Service Controls for sensitive data perimeters, Security Command Center findings. Use separate projects per environment (dev/staging/prod) with a billing account linked.`,
    },
    auth: {
      title: 'GCP authentication & configurations',
      body: `User login: gcloud auth login (opens browser) → gcloud auth list → gcloud config set project PROJECT_ID. Application Default Credentials (for SDKs/tools): gcloud auth application-default login (writes ~/.config/gcloud/application_default_credentials.json) or set GOOGLE_APPLICATION_CREDENTIALS to a service-account JSON key (discouraged — prefer attached service accounts / Workload Identity).
On GCP resources: attach a service account to the VM/Cloud Run/GKE workload (metadata server) instead of keys. GKE Workload Identity Federation for GKE maps Kubernetes service accounts to Google service accounts. External CI: Workload Identity Federation (GitHub Actions/GitLab) → short-lived tokens, no keys.
Named configurations: gcloud config configurations create dev; gcloud config configurations activate dev; gcloud config list. Impersonation: gcloud ... --impersonate-service-account=SA_EMAIL (requires roles/iam.serviceAccountTokenCreator). Access token for REST calls: gcloud auth print-access-token (short-lived) / gcloud auth application-default print-access-token.`,
    },
    cli: {
      title: 'gcloud / gsutil cheat-sheet',
      body: `Config: gcloud config list ; gcloud config set project PROJECT ; gcloud config set compute/region REGION ; gcloud config set compute/zone ZONE
Compute: gcloud compute instances list --format="table(name,zone,status,machineType)" ; gcloud compute ssh VM --zone Z ; gcloud compute firewall-rules list
GKE: gcloud container clusters list ; gcloud container clusters get-credentials CLUSTER --zone Z ; kubectl get pods -A
Cloud Run: gcloud run services list ; gcloud run deploy SERVICE --image REGION-docker.pkg.dev/P/r/i:tag --region R ; gcloud run services describe SERVICE --region R
Storage: gcloud storage ls gs://bucket/ ; gcloud storage cp -r ./dir gs://bucket/dir ; gcloud storage rm gs://bucket/key ; gsutil ls -l gs://bucket
IAM: gcloud projects get-iam-policy PROJECT --flatten="bindings[].members" --filter="bindings.role:roles/owner" ; gcloud iam service-accounts list
Formatting: --format="table(...)" / json / yaml ; --filter="status=RUNNING" ; --project ; --quiet.`,
    },
    compute: {
      title: 'GCP compute (Compute Engine, GKE, Cloud Run, Functions)',
      body: `Compute Engine: machine families (e2, n2, c3...), persistent disks, snapshots, instance templates + managed instance groups (autoscaling, rolling updates), startup scripts, IAM service account attached to the VM, no external IP + IAP Tunnel for SSH (gcloud compute ssh --tunnel-through-iap), OS Login, organization policies for external IPs.
GKE: Autopilot (Google-managed nodes) vs Standard (node pools, autoscaling); Workload Identity Federation for GKE; Binary Authorization; private clusters; gcloud container clusters create-auto / get-credentials; kubectl and Gateway API/Ingress.
Cloud Run: container per service, autoscaling to zero, request-based or CPU-always-on, min/max instances, concurrency, revisions + traffic splits (gcloud run deploy --image ... --tag / gcloud run services update-traffic), secrets mounted from Secret Manager, service account per service, VPC connector / Direct VPC egress, custom domains, IAP/Identity Platform auth.
Cloud Functions (2nd gen runs on Cloud Run): eventarc triggers (GCS object finalize, Pub/Sub, Firestore), HTTP functions; prefer Cloud Run jobs for long batch work.`,
    },
    storage: {
      title: 'GCP storage (Cloud Storage, disks, Filestore)',
      body: `Cloud Storage (GCS): buckets are globally unique; storage classes Standard / Nearline / Coldline / Archive; Autoclass; lifecycle rules (delete/transition by age/createdBefore/prefix); versioning + object retention / bucket lock (WORM); uniform bucket-level access (recommended — IAM only, no per-object ACLs); public access prevention; CMEK / CSEK; signed URLs (V4) for temporary access; gcloud storage / gsutil; gsutil -m for parallel transfers; Transfer Service / Storage Transfer Service for large moves; event notifications via Pub/Sub (gcloud storage buckets notifications create).
Signed URL example: gcloud storage sign-url gs://bucket/object --duration=1h --private-key-file=key.json.
Disks: Persistent Disk (standard/SSD/balanced), Hyperdisk, regional PD (sync replication), snapshots (incremental) & snapshot schedules.
Filestore: managed NFS for shared POSIX workloads.
Security/audit: bucket IAM with least privilege, audit logs (data access logs for GCS enabled per bucket/project), VPC Service Controls perimeter.`,
    },
    serverless: {
      title: 'GCP serverless & messaging',
      body: `Cloud Run + Eventarc + Pub/Sub + Cloud Tasks + Workflows (and Cloud Scheduler) cover most event-driven and batch designs. Cloud Run services (HTTP/gRPC) and jobs (run to completion); request timeout up to 60 min; concurrency per instance; instances autoscale with queue depth for workers (Cloud Tasks / Push subscriptions).
Pub/Sub: topics, subscriptions (pull vs push, ordered delivery with ordering keys, dead-letter topics, retention, filtering); at-least-once delivery → make consumers idempotent. Eventarc routes events from Google Cloud sources (GCS, Pub/Sub, Firestore, Audit Logs) to Cloud Run/Functions/Workflows.
Cloud Tasks: queues with rate limits, retries, deduplication — good for per-task HTTP delivery control. Workflows: YAML/JSON orchestration of HTTP calls with retries; Cloud Scheduler for cron. Best practice: service accounts per service with minimal roles, Secret Manager for secrets, structured logs, retry/backoff + DLQ for async paths, budget alerts.`,
    },
    iam: {
      title: 'GCP IAM & service accounts',
      body: `IAM policy = set of bindings {role, members} on a resource (organization/folder/project/bucket/etc.) + inheritance down the tree; allow-only. Roles: basic (Owner/Editor/Viewer — avoid in production), predefined (e.g. roles/storage.objectViewer, roles/run.invoker, roles/cloudsql.client), custom roles. Members: user:, group:, serviceAccount:, domain:, allUsers/allAuthenticatedUsers (public — avoid).
Service accounts: identities for workloads (email like NAME@PROJECT.iam.gserviceaccount.com); attach to resources, impersonate with gcloud --impersonate-service-account; disable key creation via org policy iam.disableServiceAccountKeyCreation; Workload Identity Federation for external workloads; Workload Identity Federation for GKE for pods. Grant roles to the SA itself (roles/run.invoker etc.) and actAs on the SA only to who needs it.
Commands: gcloud projects get-iam-policy PROJECT ; gcloud projects add-iam-policy-binding PROJECT --member=serviceAccount:SA --role=roles/run.invoker ; gcloud iam roles describe roles/editor ; gcloud policy-intelligence / IAM Recommender for unused permissions; Policy Analyzer for "who can access this resource".`,
    },
    logs: {
      title: 'GCP observability (Cloud Logging, Monitoring, Trace)',
      body: `Cloud Logging: structured JSON logs to stdout/stderr from Cloud Run/Functions/GKE are ingested automatically (severity field, jsonPayload); Logs Explorer + Log Analytics (SQL over logs); log sinks to BigQuery/GCS/Pub/Sub for retention/export; exclusions to cut cost; retention buckets (30 days default, custom buckets longer); log-based metrics and alerting policies.
CLI: gcloud logging read 'resource.type="cloud_run_revision" AND resource.labels.service_name="api" AND severity>=ERROR' --limit=30 --freshness=1h --format=json ; gcloud logging logs list ; gcloud logging sinks list.
Cloud Monitoring: metrics (uptime checks, dashboards, alert policies, notification channels), SLOs; Cloud Trace (distributed traces, OpenTelemetry), Error Reporting (grouped exceptions), Profiler.
Best practices: JSON logs with severity, message, request id/trace; no PII in logs; alert on symptoms (error rate, latency, saturation) rather than causes; audit logs (Admin Activity always on; Data Access logs opt-in).`,
    },
    iac: {
      title: 'GCP infrastructure as code (Terraform, Config Controller)',
      body: `Terraform with the google / google-beta providers is the standard: backend "gcs" for remote state (versioned bucket + prefix per env); modules (network, project-factory, gke, cloud-run); google_project_iam_member (never _binding with broad members) for least privilege; google_service_account + IAM; plan in CI with Workload Identity Federation, apply after review.
Config Connector / Config Controller: manage GCP resources as Kubernetes CRDs (GitOps with Config Sync). Deployment Manager is legacy — avoid for new projects. gcloud-based scripts are fine for quick ops but keep idempotent.
Principles: one folder/project per environment, org policies as code (e.g. disable SA keys, restrict external IPs, enforce uniform bucket access), labels for cost allocation, budget alerts, state locking via GCS, separate service accounts for Terraform per folder/project, drift detection by scheduled terraform plan.`,
    },
  },
};

const ALIASES: Record<string, string> = {
  identity: 'auth', login: 'auth', credentials: 'auth', sso: 'auth', oauth: 'auth', adc: 'auth', rbac: 'iam', 'entra': 'iam', 'entraid': 'iam', 'permissions': 'iam', 'policies': 'iam',
  commands: 'cli', cheatsheet: 'cli', bash: 'cli', shell: 'cli',
  ec2: 'compute', lambda: 'compute', ecs: 'compute', eks: 'compute', aks: 'compute', vm: 'compute', gke: 'compute', 'cloudrun': 'compute', 'functions': 'compute', 'appservice': 'compute',
  s3: 'storage', blob: 'storage', gcs: 'storage', buckets: 'storage', disks: 'storage', ebs: 'storage',
  events: 'serverless', messaging: 'serverless', pubsub: 'serverless', sqs: 'serverless', sns: 'serverless', eventarc: 'serverless', servicebus: 'serverless', step: 'serverless',
  cloudwatch: 'logs', cloudtrail: 'logs', monitoring: 'logs', xray: 'logs', loganalytics: 'logs', kql: 'logs', tracing: 'logs', activity: 'logs',
  cost: 'cli', billing: 'cli', pricing: 'cli', security: 'iam',
  terraform: 'iac', bicep: 'iac', cloudformation: 'iac', cdk: 'iac', 'arm': 'iac', deployment: 'iac',
};

interface CloudGuideArgs {
  provider: Provider;
  topic?: string;
  query?: string;
}

export const cloudGuideTool: ToolDef<CloudGuideArgs> = {
  name: 'cloud_guide',
  description:
    'Local reference and CLI cheat-sheets for AWS, Azure and GCP. Specify provider (aws | azure | gcp) and a topic — overview, auth, cli, compute, storage, serverless, iam, logs, iac — or a query string to search that provider\'s topics. Covers authentication, common commands, least-privilege IAM, logging and IaC. No network. General guidance; verify against current provider documentation.',
  parameters: {
    type: 'object',
    properties: {
      provider: { type: 'string', enum: ['aws', 'azure', 'gcp'], description: 'Cloud provider.' },
      topic: { type: 'string', description: 'overview, auth, cli, compute, storage, serverless, iam, logs, iac.' },
      query: { type: 'string', description: 'Keywords to search within the provider\'s topics.' },
    },
    required: ['provider'],
  },
  kind: 'read',
  confirm: false,
  summarize: (a) => `${a.provider}${a.topic ? ` · ${a.topic}` : ''}${a.query ? ` · "${String(a.query).slice(0, 30)}"` : ''}`,
  async execute(args) {
    const provider = String(args.provider ?? '').toLowerCase() as Provider;
    if (!PROVIDERS.includes(provider)) throw new ToolError('provider must be one of: aws, azure, gcp.');
    const corpus = TOPICS[provider];
    const note = '\n\n— General guidance; check the current provider documentation for exact flags and limits.';
    if (typeof args.topic === 'string' && args.topic.trim()) {
      const n = args.topic.trim().toLowerCase().replace(/[\s_-]+/g, '');
      const keys = Object.keys(corpus);
      let key = keys.find((k) => k.toLowerCase() === n);
      if (!key) key = keys.find((k) => k.toLowerCase().includes(n) || corpus[k].title.toLowerCase().includes(n));
      if (!key) key = ALIASES[n];
      if (key && corpus[key]) return { content: `${corpus[key].title} [${provider} · ${key}]\n\n${corpus[key].body}${note}`, display: `cloud_guide ${provider} · ${key}`, ok: true };
      if (!(typeof args.query === 'string' && args.query.trim())) {
        return { content: `Unknown topic "${args.topic}" for ${provider}. Available: ${keys.join(', ')}.`, display: `cloud_guide ${provider} · unknown topic`, ok: false };
      }
    }
    if (typeof args.query === 'string' && args.query.trim()) {
      const words = args.query.toLowerCase().split(/\s+/).filter((w) => w.length > 1);
      const hits: Array<{ key: string; title: string; lines: string[]; score: number }> = [];
      for (const [key, topic] of Object.entries(corpus)) {
        const scored = topic.body
          .split('\n')
          .map((line) => ({ line, s: words.reduce((acc, w) => acc + (line.toLowerCase().includes(w) ? 1 : 0), 0) }))
          .filter((x) => x.s > 0)
          .sort((a, b) => b.s - a.s);
        if (scored.length) hits.push({ key, title: topic.title, lines: scored.slice(0, 10).map((x) => x.line), score: scored.reduce((a, b) => a + b.s, 0) });
      }
      hits.sort((a, b) => b.score - a.score);
      if (!hits.length) return { content: `No ${provider} topics match "${args.query}". Topics: ${Object.keys(corpus).join(', ')}.`, display: `cloud_guide ${provider} · 0 matches`, ok: false };
      const body = hits.slice(0, 4).map((h) => `## ${h.title} [${provider} · ${h.key}]\n${h.lines.map((l) => `  ${l}`).join('\n')}`).join('\n\n');
      return { content: `${provider.toUpperCase()} matches for "${args.query}":\n\n${body}${note}`, display: `cloud_guide ${provider} · "${args.query.slice(0, 30)}"`, ok: true };
    }
    const ov = corpus.overview;
    return { content: `${ov.title} [${provider}]\n\n${ov.body}\n\nAvailable topics: ${Object.keys(corpus).join(', ')}.${note}`, display: `cloud_guide ${provider} · overview`, ok: true };
  },
};

// ===========================================================================
// cloud_cli
// ===========================================================================

function quoteArg(a: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(a) ? a : `"${a.replace(/"/g, '\\"')}"`;
}

function killTree(child: ChildProcess): void {
  if (child.pid === undefined) return;
  try {
    if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    else child.kill('SIGKILL');
  } catch {
    // ignore
  }
  try {
    child.kill();
  } catch {
    // ignore
  }
}

const INSTALL_HINT: Record<Provider, string> = {
  aws: 'Install the AWS CLI v2 (https://docs.aws.amazon.com/cli/) and configure a profile (aws configure sso).',
  azure: 'Install the Azure CLI (https://learn.microsoft.com/cli/azure/install-azure-cli) and run az login.',
  gcp: 'Install the Google Cloud CLI (https://cloud.google.com/sdk/docs/install) and run gcloud auth login.',
};

interface CloudCliArgs {
  provider: Provider;
  args: string[];
  timeout_ms?: number;
}

export const cloudCliTool: ToolDef<CloudCliArgs> = {
  name: 'cloud_cli',
  description:
    'Run the locally installed cloud CLI with an argument array (no shell involved): provider "aws" → `aws ...`, "azure" → `az ...`, "gcp" → `gcloud ...`. Use it for live cloud inspection or changes the user has credentials for (e.g. args: ["sts","get-caller-identity"], ["s3","ls"], ["account","show"], ["compute","instances","list"]). Uses the user\'s existing CLI login/profile and environment. The exact command is shown and must be approved; output is captured and returned to you. If the CLI is not installed, use cloud_guide instead.',
  parameters: {
    type: 'object',
    properties: {
      provider: { type: 'string', enum: ['aws', 'azure', 'gcp'], description: 'Which CLI to run.' },
      args: { type: 'array', items: { type: 'string' }, description: 'Arguments passed to the CLI, e.g. ["s3", "ls", "s3://my-bucket"] or ["account", "show"].' },
      timeout_ms: { type: 'integer', description: 'Timeout in ms (default 90000, max 300000).' },
    },
    required: ['provider', 'args'],
  },
  kind: 'exec',
  confirm: true,
  summarize: (a) => `${BIN[a.provider as Provider] ?? a.provider} ${Array.isArray(a.args) ? a.args.join(' ') : ''}`.slice(0, 90),
  async preview(args) {
    const provider = String(args.provider ?? '').toLowerCase() as Provider;
    if (!PROVIDERS.includes(provider)) throw new ToolError('provider must be one of: aws, azure, gcp.');
    if (!Array.isArray(args.args) || args.args.some((x) => typeof x !== 'string')) throw new ToolError('args must be an array of strings.');
    const cmd = [BIN[provider], ...args.args].map(quoteArg).join(' ');
    return { kind: 'command', title: `cloud_cli · ${provider}`, command: cmd };
  },
  async execute(args, rt) {
    const provider = String(args.provider ?? '').toLowerCase() as Provider;
    if (!PROVIDERS.includes(provider)) throw new ToolError('provider must be one of: aws, azure, gcp.');
    if (!Array.isArray(args.args) || args.args.some((x) => typeof x !== 'string')) throw new ToolError('args must be an array of strings.');
    const bin = BIN[provider];
    const argv = args.args;
    const timeoutMs = Math.max(2000, Math.min(300_000, Math.floor(Number(args.timeout_ms) || 90_000)));
    const started = Date.now();
    return await new Promise((resolve, reject) => {
      let child: ChildProcess;
      try {
        child = spawn(bin, argv, { cwd: rt.cwd, env: process.env, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      } catch (e) {
        reject(new ToolError(`Failed to start ${bin}: ${(e as Error).message}. ${INSTALL_HINT[provider]}`));
        return;
      }
      let output = '';
      let settled = false;
      const append = (d: string): void => {
        if (output.length < 500_000) output += d;
        rt.onOutput?.(d);
      };
      child.stdout?.setEncoding('utf8');
      child.stderr?.setEncoding('utf8');
      child.stdout?.on('data', append);
      child.stderr?.on('data', append);
      let timedOut = false;
      let cancelled = false;
      const timer = setTimeout(() => {
        timedOut = true;
        killTree(child);
      }, timeoutMs);
      const onAbort = (): void => {
        cancelled = true;
        killTree(child);
      };
      if (rt.signal?.aborted) onAbort();
      else rt.signal?.addEventListener('abort', onAbort, { once: true });
      child.on('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        rt.signal?.removeEventListener('abort', onAbort);
        const e = err as NodeJS.ErrnoException;
        if (e.code === 'ENOENT') reject(new ToolError(`The ${bin} CLI is not installed or not on PATH. ${INSTALL_HINT[provider]} Meanwhile use cloud_guide for reference.`));
        else reject(new ToolError(`Failed to start ${bin}: ${err.message}`));
      });
      child.on('close', (code, sig) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        rt.signal?.removeEventListener('abort', onAbort);
        const ms = Date.now() - started;
        const notes = [timedOut ? `timed out after ${ms}ms` : '', cancelled ? 'cancelled by user' : ''].filter(Boolean);
        const body = output.trim() === '' ? '(no output)' : output.replace(/\s+$/, '').slice(0, 60_000);
        const content = `[${[code === null ? `exit ${sig ?? '?'}` : `exit code ${code}`, `${ms}ms`, ...notes].join(' · ')}]\n${body}`;
        resolve({
          content,
          display: `cloud_cli ${provider} ${argv.slice(0, 3).join(' ')} · exit ${code ?? sig ?? '?'}`,
          ok: code === 0 && !timedOut && !cancelled,
        });
      });
    });
  },
};
