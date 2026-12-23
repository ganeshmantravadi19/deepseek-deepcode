/**
 * Built-in platform tools (local references + kubectl runner):
 *   palantir_guide, dataiku_guide  — platform references (Foundry / DSS)
 *   terraform_guide, pulumi_guide  — infrastructure-as-code references
 *   kubernetes_guide, kubectl_cli  — Kubernetes reference and a kubectl runner (approval required)
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { ToolError, type ToolDef } from './types.ts';

interface Topic {
  title: string;
  body: string;
}
type Corpus = Record<string, Topic>;

function makeGuide(name: string, label: string, corpus: Corpus, aliases: Record<string, string>, description: string): ToolDef<{ topic?: string; query?: string }> {
  const keys = Object.keys(corpus);
  return {
    name,
    description: `${description} Pass "topic" (${keys.join(', ')}; common aliases work) to read a topic, or "query" to search all topics. No network. General guidance; verify against current platform documentation.`,
    parameters: {
      type: 'object',
      properties: {
        topic: { type: 'string', description: `Topic: ${keys.join(', ')}.` },
        query: { type: 'string', description: 'Keywords to search across topics.' },
      },
    },
    kind: 'read',
    confirm: false,
    summarize: (a) => String(a.topic ?? a.query ?? 'overview').slice(0, 50),
    async execute(args) {
      const note = `\n\n— ${label}: general guidance; verify exact API names, flags and limits against the current documentation for your version.`;
      if (typeof args.topic === 'string' && args.topic.trim()) {
        const n = args.topic.trim().toLowerCase().replace(/[\s_-]+/g, '');
        let key = keys.find((k) => k.toLowerCase() === n);
        if (!key) key = keys.find((k) => k.toLowerCase().includes(n) || corpus[k].title.toLowerCase().includes(n));
        if (!key) key = aliases[n];
        if (key && corpus[key]) return { content: `${corpus[key].title} [topic: ${key}]\n\n${corpus[key].body}${note}`, display: `${name} · ${key}`, ok: true };
        if (!(typeof args.query === 'string' && args.query.trim())) return { content: `Unknown topic "${args.topic}". Available: ${keys.join(', ')}.`, display: `${name} · unknown topic`, ok: false };
      }
      if (typeof args.query === 'string' && args.query.trim()) {
        const words = args.query.toLowerCase().split(/\s+/).filter((w) => w.length > 2);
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
        if (!hits.length) return { content: `No ${name} topics match "${args.query}". Topics: ${keys.join(', ')}.`, display: `${name} · 0 matches`, ok: false };
        const body = hits.slice(0, 4).map((h) => `## ${h.title} [topic: ${h.key}]\n${h.lines.map((l) => `  ${l}`).join('\n')}`).join('\n\n');
        return { content: `${label} matches for "${args.query}":\n\n${body}${note}`, display: `${name} · "${args.query.slice(0, 40)}"`, ok: true };
      }
      return { content: `${corpus.overview.title}\n\n${corpus.overview.body}\n\nAvailable topics: ${keys.join(', ')}.${note}`, display: `${name} · overview`, ok: true };
    },
  };
}

// ===========================================================================
// Palantir Foundry
// ===========================================================================

const PALANTIR: Corpus = {
  overview: {
    title: 'Palantir Foundry overview',
    body: `Palantir Foundry is a data integration + ontology platform. Core concepts: Data connection (sources/syncs), Datasets (transactional, schema-checked tabular/streaming data; "transactions" append/snapshot), Transforms (compute data with Spark/SQL/Python or pipeline builder), Schedules & Builds, Data Lineage, Ontology (objects, properties, links, actions backed by datasets), Workshop (low-code app builder), Quiver & Contour (analysis), Code Repositories (Python transforms, TypeScript functions, frontend apps), Marketplace (data products), AIP (LLM-powered workflows, agents, AIP Logic), Apollo (deployment), Gotham (investigation/intelligence).
Developer surfaces: Foundry APIs (REST, ontology APIs, datasets API v2), Python SDK (foundry-platform-python / foundry-sdk / transforms API), TypeScript OSDK generated per ontology, Code Repositories (git-backed), Functions (TypeScript/Python) callable from Workshop/Slate/Actions, compute modules for heavy jobs. Access is controlled by projects, role-based permissions and compartments/markings; data lineage & audit are first-class.
Security model: the platform is typically deployed in the customer's cloud (Foundry enrollment); APIs use bearer tokens from the host / OAuth2 clients, and requests are scoped per stack URL (https://<your-stack>.palantirfoundry.com).`,
  },
  datasets: {
    title: 'Foundry datasets & transforms',
    body: `Datasets: strongly-typed tabular (or unstructured) data stored in Foundry; every change is a transaction (APPEND, UPDATE, SNAPSHOT, DELETE) with branches; views are derived datasets. Schemas (field names/types) are enforced on write; primary keys optional.
Reading/writing via APIs: Datasets API v2 (/api/v2/datasets/{rid}/...) for metadata, schemas, transactions, branches; upload small files via "create transaction → upload file → commit"; read via "get file from transaction" or export. REST endpoints follow the stack base URL and use Data:read / Data:write scopes with an OAuth token.
Transforms: Python transforms (foundry.transforms / transforms.api decorators: @transform, transform_df, .inputs(), .output(), incremental transforms @incremental), SQL transforms, Spark, Pipeline Builder (visual). Each transform maps input datasets to output datasets, runs in the Foundry Spark environment with pinned code environments.
(Re)building: schedules / triggers (time, data update, file arrival), build graph respects lineage; incremental builds append only new rows. Best practices: idempotent SNAPSHOT writes, schema evolution awareness, small files avoidance (coalesce), partition columns for large data, tests & data quality checks (expectations), document datasets in Marketplace.`,
  },
  ontology: {
    title: 'Foundry Ontology',
    body: `Ontology = the operational layer: object types (instances of an entity, backed by one or more datasets via object storage v2), properties (including title, Geo, arrays), link types (relationships between objects with cardinality), action types (write-back operations with forms, validation, side effects on objects/datasets/notifications), interfaces (shared shapes), and object type groups.
Building: Ontology Manager (create object types from datasets, map properties, define primary key / title property, link types via foreign keys or join tables, action types with parameters and submission criteria). Objects are indexed from backing datasets; sync modes and edits (direct edits stored on object storage, then reflected to backing datasets or separate edit datasets).
Consuming: Ontology APIs (v2: /api/v2/ontologies/{ontology}/objects/{objectType}/query with filters, search around for linked objects, aggregations), OSDK (type-safe SDK generated from the ontology: TypeScript, Python, etc.), Workshop (objects, object sets, filters, charts, actions), Quiver (explore objects), Functions and AIP Logic for logic/agents, Actions for writes.
Design tips: model around decisions (what users act on), keep object types focused, avoid duplicating the warehouse schema 1:1, define good title properties and links for navigation, use action types for all writes (auditing, permissions), track object type lineage and indexing status.`,
  },
  api: {
    title: 'Foundry APIs & authentication',
    body: `Stack URL: every API call goes to https://<your-enrollment>.palantirfoundry.com. Auth: Foundry-issued bearer tokens (from Developer Console → OAuth clients / personal tokens for development), or per-user tokens from the host application; headers Authorization: Bearer <token>. Never commit tokens; use OAuth client credentials (client id + secret stored in a secret manager) for service integrations, rotate regularly.
REST API groups: Datasets (/api/v2/datasets), Ontologies (/api/v2/ontologies/{ontology}/...), Functions (/api/v2/functions/...), Pipelines/Lineage (/api/v2/...), Users/Groups/Projects/Files/Folders, Notepad, Quiver, Marketplace. Use the API Explorer (Developer Console → API docs) to discover exact paths and request bodies for your stack version.
Python SDK: foundry-platform-python (generated client: client = FoundryClient(auth=UserTokenAuth(hostname=..., token=...)) or ConfidentialClientAuth for OAuth) — exposes datasets, ontology, functions services that mirror the REST API. Transforms-side: the transforms Python library runs inside Foundry code repositories (not for local dev without a Foundry runtime).
Rate limits/errors: 4xx with JSON error bodies (PERMISSION_DENIED, NOT_FOUND, INVALID_ARGUMENT); pagination via pageToken/pageSize; large data via datasets upload/download rather than REST rows. Log requests with correlation ids; handle 429 with backoff.`,
  },
  aip: {
    title: 'AIP, Functions and Workshop',
    body: `AIP (Artificial Intelligence Platform) in Foundry: LLM-backed features — AIP Logic (no-code/low-code functions with LLMs, tools, ontology queries and actions), AIP Agents (agentic assistants with tools), AIP Assist (in-product assistant), AIP Evals (evaluate prompts/models), model integration via Model Catalog / bring-your-own model endpoints. Use AIP with ontology tools and strict tool permissions; prompt-injection and data-exposure risks must be assessed per use case.
Functions: TypeScript/Python functions in Code Repositories (functions-api / @foundry/functions-api) deployed as versioned functions callable from Workshop, Slate, Actions, AIP Logic and the API; they can query objects/aggregations, call external APIs and use secrets from the secrets manager.
Workshop: widget-based application builder over objects/object sets; variables, events, actions, AIP Logic widgets; Slate for custom HTML/React-like layouts; publish to Marketplace or Foundry user base with role-based access.
Code Repositories: git-versioned projects with branches, CI/checks, releases; map to pipelines (transforms) or function libraries.`,
  },
};

const PALANTIR_ALIASES: Record<string, string> = {
  foundry: 'overview', platform: 'overview', data: 'datasets', transforms: 'datasets', pipeline: 'datasets', spark: 'datasets', sql: 'datasets', 'datasetsapi': 'datasets',
  object: 'ontology', objects: 'ontology', action: 'ontology', actions: 'ontology', osdk: 'ontology', workshop: 'aip', functions: 'aip', aip: 'aip', agents: 'aip', llm: 'aip',
  rest: 'api', auth: 'api', oauth: 'api', tokens: 'api', 'python': 'api', sdk: 'api', 'apiexplorer': 'api', developer: 'api', secrets: 'api',
  lineage: 'overview', schedule: 'datasets', builds: 'datasets', incremental: 'datasets',
};

export const palantirGuideTool = makeGuide(
  'palantir_guide',
  'Palantir Foundry',
  PALANTIR,
  PALANTIR_ALIASES,
  'Local reference for Palantir Foundry development: platform concepts, datasets and transforms, the Ontology (object types, links, actions, OSDK), Foundry REST APIs and authentication, functions, Workshop and AIP.',
);

// ===========================================================================
// Dataiku DSS
// ===========================================================================

const DATAIKU: Corpus = {
  overview: {
    title: 'Dataiku DSS overview',
    body: `Dataiku DSS (Data Science Studio) is a collaborative platform for analytics and AI. Core objects: projects (containers), flow (visual DAG of datasets and recipes), datasets (uploaded files, SQL tables, filesystem, cloud storage, API), recipes (visual/ code: SQL, Python, R, Shell, Hive, Spark, Sync, Prepare, Join, Group, Window, Sampling), managed folders, models (ML trained via Visual ML / AutoML with evaluation stores and deployment), scenarios (automation with triggers and steps), API nodes (expose prediction/endpoints as REST APIs), dashboards (webapps, charts), metrics & checks, code environments (Python/R packages), connections (to data sources and the DSS internal storage). Govern for catalog/lineage/quality. Access via project permissions, user groups, zones.
Developer surfaces: Python API (import dataiku; dataiku.DSSClient for the public REST API, dataiku.Dataset, dataiku.core.flow, dataiku.api_client for admin), public REST API (/public/api/... with API keys), plugins (custom recipes/connectors/components written in Python or JS), code studios, webapps (Flask/Streamlit/Dash/Bokeh).
Governance: project folders, shared objects (code envs, connections, plugins), bundles (export/import projects across instances), version control on projects (git).`,
  },
  flow: {
    title: 'DSS flow, datasets and recipes',
    body: `Every project is a flow: nodes are datasets (and folders/models), edges are recipe inputs → outputs. Recipes: Prepare (visual transformations), SQL (on SQL datasets), Python (pandas or Snowpark/Spark depending on engine; read: dss_dataset = dataiku.Dataset("name"); df = dss_dataset.get_dataframe(); write: output = dataiku.Dataset("out"); output.write_with_schema(df)), Sync, Join/Group/Window/Pivot, Distinct, Sampling, Stack, Download/Upload, Export. Managed folders store arbitrary files (code, models, assets) readable by recipes.
Partitioning: datasets can be partitioned (time range, discrete values, equality) to process slices incrementally and run recipes on a partition. Metrics & checks: dataset metrics (row count, min/max, distinct, SQL probes) and checks can fail scenarios.
Flow zones: group related nodes and control dependencies/permissions. Scenario triggers (time-based, dataset modification, custom Python) can rebuild the downstream "build" (build mode: recursive / explicit).
Best practices: declarative Prepare/SQL where possible, Python for complex logic; write to new datasets; set schemas explicitly; use metrics/checks + scenarios for data quality; document and tag datasets; avoid hardcoded connection names in code (use project variables / connections API).`,
  },
  api: {
    title: 'DSS public REST API & Python client',
    body: `Base URL: https://<dss-host>/public/api/ (e.g. /public/api/projects/, /public/api/projects/{projectKey}/datasets/{datasetName}/data/, ...). Auth: API key in header "Authorization: Bearer <api-key>" (create in Profile → API keys, scoped to project or global); DSSClient("https://host", api_key="...") from dataikuapis (dataiku-api-client package).
Common calls: list projects GET /projects/; get dataset data (first rows) GET /projects/{key}/datasets/{name}/data/?limit=50 ; run a recipe POST /projects/{key}/recipes/{name}/run ; build a dataset POST /projects/{key}/datasets/{name}/build (or via flow); run a scenario POST /projects/{key}/scenarios/{id}/run ; list scenarios; query datasets via SQL when the connection allows (list/get SQL query endpoints); ML: /projects/{key}/savedmodels/ and attached prediction API.
Python inside DSS code: import dataiku; dataiku.Dataset / dataiku.core.flow / dataiku.api_client().get_project(key) — these run inside DSS's Python (code env). Outside DSS, use the public API (REST or dataiku-api-client).
Admin API: /public/api/admin/... (connections, users, groups, code envs, global variables); project API keys; rate limits are server-configured; errors return JSON {message, details, statusCode}.`,
  },
  ml: {
    title: 'DSS machine learning & deployment',
    body: `Visual ML: train models in "Lab" (modeling sections) on a dataset with a target; algorithms (logistic/linear regression, trees/forests, XGBoost, LightGBM, neural nets, k-means, etc.), feature handling, sample weights, train/test split, cross-validation, metrics (AUC, accuracy, F1, RMSE, ...), and evaluation stores (saved model versions with metrics). Retrain via scenarios.
Saved models: versioned, deployable to Score recipes (batch scoring dataset → predictions), Evaluation recipes (compare models), or as an API endpoint in an API Service (expose model/function as a REST endpoint). API Services can chain endpoints (predict, explain, custom Python function endpoints) with API keys and governance.
Model fairness / explainability: partial dependence, permutation importance, SHAP-like explanations in visual analysis; drift monitoring via metrics on scored data. MLOps: registry of model versions in project; promote across projects via bundles or model export.`,
  },
  scenarios: {
    title: 'DSS scenarios, automation & governance',
    body: `Scenarios automate work in a project: triggers (time-based, dataset modification, custom Python, webapp triggers) + steps (build datasets/recursive, run recipes, execute SQL, run Python code, call API, send messages/email, run checks). Step reporting shows success/failure; scenario runs are logged and can run as different users.
Typical pipeline: trigger on source update → build downstream datasets recursively → run checks/metrics (fail condition) → retrain model and evaluate → deploy new model version → notify. Reporting: scenario reporters (email/Slack/webhook) and run history.
Governance and ops: project bundles (export/import projects with their objects), code environments (versioned Python/R packages) and containerized execution (DSS runs Python in docker images), connections with per-connection credentials, flow zones/object sharing, project version control (git) and instance-level backup, audit logs, user/group management, API keys lifecycle, custom plugins as project-wide assets. Health: /public/api/admin/monitoring/ (instance health), scenario run history, internal audit logs.`,
  },
};

const DATAIKU_ALIASES: Record<string, string> = {
  dss: 'overview', platform: 'overview', recipes: 'flow', recipe: 'flow', datasets: 'flow', dataset: 'flow', python: 'flow', prepare: 'flow', sql: 'flow', partitions: 'flow',
  rest: 'api', restapi: 'api', client: 'api', authentication: 'api', apikey: 'api', 'publicapi': 'api', connections: 'api',
  machinelearning: 'ml', model: 'ml', models: 'ml', automl: 'ml', deployment: 'ml', scoring: 'ml', predict: 'ml',
  automation: 'scenarios', scenario: 'scenarios', triggers: 'scenarios', govern: 'scenarios', bundle: 'scenarios', governance: 'scenarios',
};

export const dataikuGuideTool = makeGuide(
  'dataiku_guide',
  'Dataiku DSS',
  DATAIKU,
  DATAIKU_ALIASES,
  'Local reference for Dataiku DSS development: project flow (datasets, recipes, Python API), the public REST API and authentication, Visual ML and deployment, scenarios/automation and governance.',
);

// ===========================================================================
// Terraform
// ===========================================================================

const TERRAFORM: Corpus = {
  overview: {
    title: 'Terraform overview',
    body: `Terraform (HashiCorp, BSL licence) is a declarative IaC tool: HCL configuration describes desired resources from providers (AWS, Azure, Google, Kubernetes, GitHub...) across multiple clouds. Core workflow: terraform init → terraform plan → terraform apply (and terraform destroy). State (terraform.tfstate) maps config to real resources; it holds sensitive data and must be stored remotely with locking.
Key concepts: providers (plugins, version pinned), resources (managed objects), data sources (read-only lookups), variables (input with type/default/validation/sensitive), locals, outputs, modules (reusable folders; registry modules), backends (remote state: s3 + dynamodb, azurerm, gcs, remote/cloud), workspaces (separate state per environment — often prefer separate directories/root modules per env), lifecycle rules (prevent_destroy, ignore_changes, create_before_destroy, replace_triggered_by), moved blocks for refactors, import blocks / terraform import, drift (terraform plan -refresh-only).
Best practices: small root modules per environment/component, remote state with locking and encryption, pin provider versions (required_providers), no secrets in .tf/.tfvars (use secret managers/CI), plan in CI and review, fmt/validate/tflint/checkov, test with terraform test or Terratest, avoid manual console changes.`,
  },
  hcl: {
    title: 'HCL language essentials',
    body: `Blocks: resource "type" "name" { ... }, data "type" "name" { ... }, variable "x" { type = string; default = "a"; description = ""; validation { condition = ...; error_message = ... } }, output "y" { value = ...; sensitive = true }, locals { a = ... }, module "m" { source = "./modules/net"; inputs... }.
Expressions: references resource_type.name.attribute, var.x, local.y, module.m.out(), data.type.name.id; strings with interpolation "prefix-\${var.name}"; heredocs <<-EOT ... EOT; for expressions [for x in var.list : upper(x) if x != ""], {for k, v in var.map : k => v}; conditionals cond ? a : b; splat var.list[*].id; functions (merge, concat, lookup, try, coalesce, jsonencode, file, templatefile, cidrsubnet, format, join, split, contains, length, flatten, toset, map).
Meta-arguments: count, for_each (with a map or set — stable keys preferred), depends_on, provider, lifecycle, provisioner (local-exec/remote-exec — avoid where possible), source in module (local path, registry, git ref).
State & import: terraform state list / show / mv / rm; terraform import aws_instance.web i-123; import { to = aws_instance.web; id = "i-123" } block (1.5+) then plan/apply. Moved blocks: moved { from = aws_instance.a; to = aws_instance.b } preserve state addresses.`,
  },
  modules: {
    title: 'Terraform modules, state and workspaces',
    body: `Modules: a directory of .tf files with variables, resources and outputs; called with module "name" { source = "./modules/x" or registry/git URL; version = "~> 5.0" (registry only) }. Root module = working directory. Keep modules focused, expose clear typed inputs with validations and defaults, outputs for ids/endpoints, document in README; avoid provider configuration inside shared modules (or use configuration_aliases).
State: backend "s3" { bucket, key, region, dynamodb_table, encrypt = true } (or azurerm { resource_group_name, storage_account_name, container_name, key }, gcs { bucket, prefix }, remote { hostname, organization, workspaces { name } }). Use separate state per environment (separate root module directories or separate backend keys/workspaces); lock via DynamoDB (S3 native lockfile is 1.10+) or backend-native locking; never commit state; sensitive values are stored in plaintext (encrypt backend, limit access).
Workspaces (terraform workspace new/list/select): same config, multiple states — okay for small variations, risky for prod/dev if config differs. Alternatives: Terragrunt (DRY wrappers, generate blocks, per-env configs), env directories with shared modules.
Refactors: terraform state mv (or moved blocks), terraform state rm + import when restructuring; plan must show "moved" not "destroy/create".`,
  },
  ci: {
    title: 'Terraform in CI/CD and testing',
    body: `CI flow: pinned Terraform version (asdf/tfenv or setup-terraform), terraform fmt -check -recursive, terraform init -backend=false for validation, terraform validate, static analysis (tflint, checkov/tfsec/trivy config), terraform plan -out=tfplan (with plan file artifact and human approval), terraform apply tfplan. Use OIDC federation to cloud (GitHub Actions → AWS role / Azure federated creds / GCP Workload Identity Federation) instead of long-lived keys; plan on PR, apply on main after approval.
Testing: terraform test (.tftest.hcl files with run blocks, variables, assertions, mock_provider), Terratest (Go), kitchen-terraform; unit test modules with mocks; policy as code (OPA/Conftest, Sentinel in HCP Terraform).
HCP Terraform / Terraform Cloud: remote runs, state, policy sets, private registry, variables sets, run triggers; CLI-driven workflow (terraform login + cloud block). Drift: scheduled plan -detailed-exitcode (exit 2 = drift) and alert.
Security: secret variables marked sensitive; never echo state; least-privilege apply roles; provider version pins; lock file .terraform.lock.hcl committed.`,
  },
};

const TERRAFORM_ALIASES: Record<string, string> = {
  state: 'modules', workspace: 'modules', workspaces: 'modules', module: 'modules', backend: 'modules', remote: 'modules',
  language: 'hcl', syntax: 'hcl', expressions: 'hcl', import: 'hcl', moved: 'hcl',
  cicd: 'ci', pipeline: 'ci', testing: 'ci', test: 'ci', policy: 'ci', 'terraformcloud': 'ci', hcp: 'ci',
  commands: 'overview', workflow: 'overview', bestpractices: 'overview', providers: 'overview', drift: 'overview',
};

export const terraformGuideTool = makeGuide(
  'terraform_guide',
  'Terraform',
  TERRAFORM,
  TERRAFORM_ALIASES,
  'Local reference for Terraform: workflow and key concepts, HCL language essentials (blocks, expressions, for_each, import, moved), modules/state/backends/workspaces, and CI/CD, testing and security practices.',
);

// ===========================================================================
// Pulumi
// ===========================================================================

const PULUMI: Corpus = {
  overview: {
    title: 'Pulumi overview',
    body: `Pulumi is an IaC SDK: infrastructure is written in general-purpose languages — TypeScript/JavaScript, Python, Go, C#, Java, YAML — that compile to a plan against providers (AWS, Azure Native/Azure Classic, GCP, Kubernetes, Cloudflare, Datadog, ... 100+). Engine: pulumi CLI + language host; program opens a stack, registers resources via the engine.
Core concepts: projects (Pulumi.yaml: name, runtime, main, config), stacks (Pulumi.<stack>.yaml: per-environment config, secrets, encrypted with passphrase or KMS/ESC; pulumi stack init/select/ls), resources (new aws.s3.Bucket(name, {...})), inputs/outputs (Output<T> async values: .apply(), pulumi.all(), .interpolate), component resources (ComponentResource subclasses to package patterns), stack references (cross-stack outputs), providers (versioned plugins, explicit provider instances for multi-region/account), aliases/import (import id option, ResourceOptions.alias), transformations, resource hooks.
Workflow: pulumi new <template> → pulumi preview → pulumi up → pulumi destroy; pulumi config set key value --secret; pulumi stack output; pulumi import; pulumi refresh. State backends: Pulumi Cloud (default), self-managed (S3, Azure Blob, GCS, local file) via backend url in Pulumi.yaml/login. Automation API runs previews/updates inside code (TypeScript/Python/Go/C#) for portals/CI.`,
  },
  stacks: {
    title: 'Pulumi projects, stacks & config',
    body: `Pulumi.yaml: name, runtime (nodejs|python|go|dotnet|yaml), description, config (defaults), main/template. Pulumi.<stack>.yaml: config entries (namespace:key: value; secure: ciphertext), encrypted with stack encryption provider (passphrase, AWS KMS, Azure Key Vault, GCP KMS, Pulumi Cloud). Commands: pulumi stack init prod ; pulumi stack select dev ; pulumi stack ls ; pulumi config set aws:region eu-west-1 ; pulumi config set --secret dbPassword ... ; pulumi config get ; pulumi config rm.
Reading config in code: new pulumi.Config() / config.require("x") / config.requireSecret("x") / config.get("x") or new pulumi.Config("<namespace>").
Stack outputs: export const bucketName = bucket.id (TS) / pulumi.export("bucketName", bucket.id) (Py); pulumi stack output bucketName --json; cross-stack via new pulumi.StackReference("org/project/prod") → getOutput("bucketName").
Environments (Pulumi ESC): environment definitions of config + secrets from providers (AWS OIDC, Vault, 1Password), opened in stacks (environment: - org/env in stack file) or in code via @pulumi/esc-sdk; oidc login in CI avoids long-lived keys.
Organisation/project/stack hierarchy; RBAC & teams in Pulumi Cloud; tags for cost; drift detection (Pulumi Cloud paid feature) / pulumi preview --diff.`,
  },
  components: {
    title: 'Pulumi components, providers & automation',
    body: `ComponentResource: class MyService extends pulumi.ComponentResource { constructor(name, args, opts) { super("my:svc:MyService", name, {}, opts); ... new ...( ..., { parent: this }); this.registerOutputs({ url }); } } — packages reusable patterns with parent/child linkage, aliases and providers. Remote component resources run in a provider host; packages published as schema-based providers (Pulumi Package schema + SDKs).
Providers: default provider from stack config (region/profile); explicit new aws.Provider("west", { region: "us-west-2" }) passed via { provider }; version pinning via package.json/pyproject/requirements or plugins; pulumi plugin ls/install. Resource options: dependsOn, protect, ignoreChanges, replaceOnChanges, aliases, import, retainOnDelete, deleteBeforeReplace, parent, transformations.
Automation API (pulumi/auto): run preview/up/destroy from code (new auto.LocalWorkspace / auto.createStack), used for CI portals, self-service, tests; combined with policy as code (CrossGuard packs) for org rules.
Testing: unit tests with mocks (setMocks / pulumi.runtime.setMocks), property tests, integration tests with Automation API on ephemeral stacks. Convert: pulumi convert --from terraform / --from arm / --from k8s etc. to bootstrap declarations from existing IaC; pulumi import for existing resources.`,
  },
  cicd: {
    title: 'Pulumi in CI/CD & security',
    body: `CI/CD: Pulumi Cloud with OIDC (pulumi auth login with GitHub Actions / GitLab / Azure federated credentials) or ESC + cloud OIDC; per-PR stack (preview + comment via pulumi/actions GitHub Action), main branch updates prod stack after approval; destroy ephemeral stacks after merge. Commands: pulumi preview --json --plan? ; pulumi up --yes --skip-preview ; pulumi stack select ; pulumi whoami.
Secrets: never plaintext config; pulumi config set --secret; ESC environment providers pull from AWS Secrets Manager/Azure Key Vault/GCP Secret Manager/Vault/1Password at deploy time; rotate keys; restrict who can read secrets (RBAC); state file backends must be encrypted (S3 SSE+KMS, Azure/GCS CMEK).
Policy as code: CrossGuard (TypeScript/Python policies: validate resource properties, enforce tags/encryption/instance sizes) run in preview/up (pulumi policy pack / org policies in Pulumi Cloud); drift detection and scheduled previews; audit logs.
Best practices: one stack per environment, component resources for shared patterns, pin provider versions, aliases for renames, protect prod critical resources, use stack references over hardcoded ids, keep state remote and locked, document outputs.`,
  },
};

const PULUMI_ALIASES: Record<string, string> = {
  project: 'stacks', config: 'stacks', stack: 'stacks', esc: 'stacks', outputs: 'stacks', state: 'stacks',
  component: 'components', componentresource: 'components', provider: 'components', automation: 'components', automationapi: 'components', testing: 'components', imports: 'components', convert: 'components',
  cicd: 'cicd', ci: 'cicd', secrets: 'cicd', policy: 'cicd', crossguard: 'cicd', security: 'cicd',
  commands: 'overview', cli: 'overview', workflow: 'overview', 'language': 'overview', sdk: 'overview',
};

export const pulumiGuideTool = makeGuide(
  'pulumi_guide',
  'Pulumi',
  PULUMI,
  PULUMI_ALIASES,
  'Local reference for Pulumi: projects/stacks/config/ESC and outputs, component resources, providers, Automation API, testing and migration; CI/CD, secrets, policy as code and security.',
);

// ===========================================================================
// Kubernetes
// ===========================================================================

const KUBERNETES: Corpus = {
  overview: {
    title: 'Kubernetes overview',
    body: `Cluster = control plane (API server, etcd, scheduler, controller manager) + nodes (kubelet, container runtime, kube-proxy/CNI). Everything is an API object in etcd; controllers reconcile desired vs actual state. Declarative YAML manifests applied with kubectl, server-side apply, Helm, Kustomize or GitOps (Argo CD / Flux).
Core objects: Namespace (isolation + RBAC scope), Pod (one or more containers, ephemeral), Deployment (ReplicaSet → pods, rolling updates), StatefulSet (stable identities + PVCs), DaemonSet (one pod per node), Job/CronJob, Service (ClusterIP/NodePort/LoadBalancer — stable virtual IP + port), Ingress / Gateway API (L7 routing/TLS), ConfigMap & Secret (env/volume config), PersistentVolume/PersistentVolumeClaim + StorageClass, ServiceAccount, Role/RoleBinding & ClusterRole/ClusterRoleBinding, NetworkPolicy, HorizontalPodAutoscaler, PodDisruptionBudget, ResourceQuota/LimitRange.
Workload requirements: containers need resource requests/limits, liveness/readiness/startup probes, non-root securityContext, immutable image tags (digest), graceful shutdown (SIGTERM + terminationGracePeriodSeconds/preStop), structured logs to stdout. Namespaces + labels are the basic organisation; RBAC is default-deny.`,
  },
  kubectl: {
    title: 'kubectl cheat-sheet',
    body: `Context: kubectl config get-contexts ; kubectl config use-context NAME ; kubectl config current-context ; kubectl cluster-info ; kubectl api-resources ; kubectl explain deploy.spec.
Explore: kubectl get pods -A -o wide ; kubectl get deploy,svc,ing -n NS ; kubectl describe pod POD -n NS ; kubectl logs POD -n NS -c CONTAINER --tail=100 -f ; kubectl logs deploy/NAME -n NS --previous ; kubectl get events -n NS --sort-by=.lastTimestamp.
Apply: kubectl apply -f file.yaml ; kubectl apply -k overlays/prod (Kustomize) ; kubectl diff -f file.yaml ; kubectl delete -f file.yaml ; kubectl rollout status deploy/NAME ; kubectl rollout restart deploy/NAME ; kubectl rollout undo deploy/NAME ; kubectl set image deploy/NAME c=img:tag.
Debug: kubectl exec -it POD -n NS -- sh ; kubectl port-forward svc/NAME 8080:80 -n NS ; kubectl run debug --rm -it --image=nicolaka/netshoot -- bash ; kubectl top pods/nodes ; kubectl auth can-i list secrets -n NS --as=system:serviceaccount:NS:SA ; kubectl get pod POD -o yaml | kubectl neat / jq.
Formatting: -o json|yaml|name|wide|custom-columns=... ; -l app=web label selector ; --field-selector status.phase=Running ; -w watch. Output clean-up: kubectl explain, kubectl diff, kubectl apply --dry-run=server -f x.yaml.`,
  },
  workloads: {
    title: 'Workloads, scaling and configuration',
    body: `Deployments: replicas, strategy (RollingUpdate maxSurge/maxUnavailable vs Recreate), minReadySeconds, revisionHistoryLimit; pod template labels must match selector. StatefulSets: serviceName (headless Service), volumeClaimTemplates, ordered pod management. DaemonSets for node agents. Jobs: completions, parallelism, backoffLimit, activeDeadlineSeconds; CronJobs: schedule (cron), concurrencyPolicy, successfulJobsHistoryLimit.
Config: ConfigMaps (envFrom, env valueFrom keyRef, volume mounts), Secrets (base64, not encryption — use external secret stores/CSI/SealedSecrets/SOPS, RBAC-restrict get/list secrets, mount as files with readOnly), projected serviceAccountToken, Downward API for pod metadata. Immutable ConfigMaps/Secrets (immutable: true) avoid accidental updates.
Probes: readiness (traffic gating), liveness (restart), startup (slow start); httpGet/tcpSocket/exec/grpc; thresholds initialDelay/failureThreshold/periodSeconds. Resources: requests (scheduling) + limits (CPU/memory), QoS classes (Guaranteed/Burstable/BestEffort), LimitRange defaults, ResourceQuota per namespace. Scaling: HPA (v2, metrics server) on CPU/memory/custom metrics; VPA; cluster autoscaler/Karpenter. Disruption: PodDisruptionBudget + node drains. Security: runAsNonRoot, allowPrivilegeEscalation:false, readOnlyRootFilesystem, capabilities drop ALL, seccompProfile RuntimeDefault, automountServiceAccountToken:false when unused.`,
  },
  networking: {
    title: 'Kubernetes networking, ingress and policies',
    body: `Pod networking: every pod gets an IP (CNI plugin); flat network by default. Service types: ClusterIP (internal virtual IP, port → targetPort → named containerPort), Headless (clusterIP: None, DNS returns pod IPs — for StatefulSets), NodePort (30000–32767 on every node), LoadBalancer (cloud LB provisioned via controller), ExternalName (CNAME). Service selectors match pod labels; EndpointSlices track readiness.
Ingress (ingressClassName, ingress controller like ingress-nginx/Traefik) routes host/path to Services with TLS termination via Secrets — or Gateway API (GatewayClass, Gateway, HTTPRoute) as the modern successor. TLS via cert-manager (Issuer/ClusterIssuer + Certificate + annotations). DNS: CoreDNS (svc.cluster.local).
Egress: NetworkPolicy (default-deny ingress + allow DNS egress is the common baseline; requires policy-supporting CNI), egress gateways/NAT, Service Mesh (Istio/Linkerd) for mTLS, retries, traffic shaping, observability.
Troubleshooting: kubectl get endpointslices -n NS ; kubectl exec ... -- nslookup svc NS ; kubectl get networkpolicy -A ; check Service targetPort vs containerPort, readiness failures, NetworkPolicy drops, Ingress class/backend service port names. Additional: Ingress/Service annotations vary by cloud controller (internal LB, static IPs, health check paths).`,
  },
  troubleshooting: {
    title: 'Kubernetes troubleshooting playbook',
    body: `Pod Pending: insufficient resources (describe pod → events), unschedulable taints/affinity, PVC unbound (StorageClass exists? WaitForFirstConsumer), ResourceQuota, node selector mismatch.
ImagePullBackOff/ErrImagePull: wrong image/registry tag, missing imagePullSecrets, network/registry auth; check events.
CrashLoopBackOff: app exits/panics — kubectl logs --previous, exit code (137 = OOMKilled → memory limit too low; 1 = app error), bad config/secret mount, failing liveness probe killing it, wrong command/args.
Running but not Ready: readiness probe failing (wrong path/port/initial delay), app not listening on 0.0.0.0, slow start; describe shows "Readiness probe failed".
No traffic: Service selector doesn't match pod labels, targetPort vs containerPort mismatch, endpoints empty, Ingress backend port name wrong, NetworkPolicy blocking, TLS secret missing; test with port-forward and a debug pod.
DNS issues: check CoreDNS pods in kube-system, ndots/resolv.conf; use fully-qualified svc.ns.svc.cluster.local if resolv settings differ.
Node issues: NotReady (kubelet down, disk/memory pressure, CNI), kubectl describe node conditions; evictions (memory/disk pressure), kubelet logs via journalctl on node.
Control plane/API errors: 403 forbidden (RBAC — kubectl auth can-i), 401 expired token (refresh kubeconfig / cloud login), 504/etcd slowness, webhook failures (ValidatingWebhookConfiguration unavailable → fail-policy), CRD not installed. Use kubectl events, describe, logs, exec, and kubectl get --raw /metrics where needed.`,
  },
  helm: {
    title: 'Helm, Kustomize and GitOps',
    body: `Helm: package manager — charts (Chart.yaml, values.yaml, templates/ with Go templates & Sprig functions, _helpers.tpl), releases (installed instances in a namespace). helm repo add/update ; helm search repo ; helm show values repo/chart ; helm template NAME ./chart -f values.yaml (render locally) ; helm install NAME repo/chart -n NS --create-namespace -f values-prod.yaml --set key=value ; helm upgrade --install NAME ... ; helm diff upgrade (plugin) ; helm history NAME ; helm rollback NAME REV ; helm uninstall NAME. Secrets are stored in Helm release Secrets (base64) — use external secret managers/SealedSecrets. Chart best practices: semantic versioning, values schema (values.schema.json), sane defaults, NOTES.txt, resource requests/limits, tests (helm test).
Kustomize (built into kubectl -k): bases + overlays; kustomization.yaml: resources, patches (strategic merge / JSON6902), images (newTag), namePrefix, labels/commonLabels, configMapGenerator/secretGenerator, replacements; env overlays (dev/staging/prod); kubectl apply -k overlays/prod — good for forking a simple base without templating.
GitOps: Argo CD (Application/AppProject CRDs, sync policies, drift detection, app-of-apps) or Flux (GitRepository, Kustomization, HelmRelease); every change via PR to git, cluster reconciles continuously; preview environments; manage secrets with SOPS/SealedSecrets/External Secrets. Progressive delivery: Argo Rollouts/Flagger for canary/blue-green.`,
  },
};

const K8S_ALIASES: Record<string, string> = {
  commands: 'kubectl', cheatsheet: 'kubectl', cli: 'kubectl', pods: 'kubectl', logs: 'kubectl', exec: 'kubectl', debug: 'troubleshooting',
  deployment: 'workloads', deployments: 'workloads', statefulset: 'workloads', configmap: 'workloads', secrets: 'workloads', probes: 'workloads', hpa: 'workloads', resources: 'workloads', security: 'workloads',
  network: 'networking', service: 'networking', ingress: 'networking', gateway: 'networking', dns: 'networking', networkpolicy: 'networking', tls: 'networking',
  crashloop: 'troubleshooting', pending: 'troubleshooting', incidents: 'troubleshooting', fix: 'troubleshooting', errors: 'troubleshooting',
  'helm': 'helm', charts: 'helm', kustomize: 'helm', gitops: 'helm', argocd: 'helm', flux: 'helm', deployments_tools: 'helm',
  rbac: 'overview', architecture: 'overview', cluster: 'overview', objects: 'overview',
};

export const kubernetesGuideTool = makeGuide(
  'kubernetes_guide',
  'Kubernetes',
  KUBERNETES,
  K8S_ALIASES,
  'Local reference for Kubernetes: architecture and core objects, kubectl cheat-sheet, workloads/scaling/config/probes/security, networking/ingress/NetworkPolicy, a troubleshooting playbook (Pending, CrashLoopBackOff, no traffic, DNS) and Helm/Kustomize/GitOps.',
);

// ===========================================================================
// kubectl_cli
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

interface KubectlArgs {
  args: string[];
  timeout_ms?: number;
}

export const kubectlCliTool: ToolDef<KubectlArgs> = {
  name: 'kubectl_cli',
  description:
    'Run the locally installed kubectl with an argument array (no shell): e.g. args ["get","pods","-A","-o","wide"], ["logs","deploy/api","-n","prod","--tail=100"], ["rollout","status","deploy/api","-n","prod"], ["apply","-f","deploy.yaml"]. Uses the user\'s current kubeconfig context and is NOT limited to the working directory. The exact command is shown and must be approved first; output is returned to you. For read-only exploration prefer commands like get/describe/logs; use kubernetes_guide for explanations and troubleshooting.',
  parameters: {
    type: 'object',
    properties: {
      args: { type: 'array', items: { type: 'string' }, description: 'Arguments to kubectl.' },
      timeout_ms: { type: 'integer', description: 'Timeout in ms (default 90000, max 300000).' },
    },
    required: ['args'],
  },
  kind: 'exec',
  confirm: true,
  summarize: (a) => `kubectl ${Array.isArray(a.args) ? a.args.join(' ') : ''}`.slice(0, 90),
  async preview(args) {
    if (!Array.isArray(args.args) || args.args.some((x) => typeof x !== 'string')) throw new ToolError('args must be an array of strings.');
    return { kind: 'command', title: 'kubectl_cli', command: ['kubectl', ...args.args].map(quoteArg).join(' ') };
  },
  async execute(args, rt) {
    if (!Array.isArray(args.args) || args.args.some((x) => typeof x !== 'string')) throw new ToolError('args must be an array of strings.');
    const argv = args.args;
    const timeoutMs = Math.max(2000, Math.min(300_000, Math.floor(Number(args.timeout_ms) || 90_000)));
    const started = Date.now();
    return await new Promise((resolve, reject) => {
      let child: ChildProcess;
      try {
        child = spawn('kubectl', argv, { cwd: rt.cwd, env: process.env, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      } catch (e) {
        reject(new ToolError(`Failed to start kubectl: ${(e as Error).message}.`));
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
        if (e.code === 'ENOENT') reject(new ToolError('kubectl is not installed or not on PATH. Install kubectl (https://kubernetes.io/docs/tasks/tools/) and configure a kubeconfig context; use kubernetes_guide meanwhile.'));
        else reject(new ToolError(`Failed to start kubectl: ${err.message}`));
      });
      child.on('close', (code, sig) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        rt.signal?.removeEventListener('abort', onAbort);
        const ms = Date.now() - started;
        const notes = [timedOut ? `timed out after ${ms}ms` : '', cancelled ? 'cancelled by user' : ''].filter(Boolean);
        const body = output.trim() === '' ? '(no output)' : output.replace(/\s+$/, '').slice(0, 60_000);
        resolve({
          content: `[${[code === null ? `exit ${sig ?? '?'}` : `exit code ${code}`, `${ms}ms`, ...notes].join(' · ')}]\n${body}`,
          display: `kubectl ${argv.slice(0, 4).join(' ')} · exit ${code ?? sig ?? '?'}`,
          ok: code === 0 && !timedOut && !cancelled,
        });
      });
    });
  },
};
