/**
 * Built-in "top-notch UI" toolset:
 *   ui_guide     — curated visual design playbook (tokens, typography, color, layout, components, motion, a11y, page archetypes)
 *   color_tool   — deterministic color math: scales, WCAG contrast, nearest accessible color, semantic palettes
 *   font_search  — search the Google Fonts catalogue (cached metadata)
 *   icon_search  — search Lucide icons (cached icon set)
 *   icon_get     — return the SVG for a Lucide icon
 */
import { fetchJson, fetchText } from './net.ts';
import { ToolError, type ToolDef } from './types.ts';

// ===========================================================================
// ui_guide
// ===========================================================================

const UI_TOPICS: Record<string, { title: string; body: string }> = {
  overview: {
    title: 'Top-notch UI: the short version',
    body: `1. Pick a point of view before pixels: who uses it, on what device, in what mood, and the ONE job the screen must do. Name the aesthetic in 3 adjectives (e.g. "calm, editorial, precise") and one signature element.
2. System before screens: define tokens once — color roles (bg, surface, surface-2, border, text, text-muted, primary, accent, success/warning/danger), a type scale (5–6 sizes, 2–3 weights), a 4/8pt spacing scale, radii (2–3 values), shadows (2–3), motion durations/easings.
3. Hierarchy carries the page: one primary action per view, clear H1, generous whitespace, alignment on a grid, consistent left edges. If everything is emphasised, nothing is.
4. Restraint: 1 accent hue + 1 neutral family + semantic status colors. Avoid pure black (#000) on pure white and vice versa; use tinted neutrals derived from the brand hue. Use at most 2 font families (often 1 sans + 1 mono).
5. Every state designed: default, hover, focus-visible, active, disabled, loading (skeletons matching final layout), empty, error, success, long content, narrow viewport.
6. Accessibility is craft: 4.5:1 text contrast (3:1 large), visible focus rings, hit targets ≥ 40–44px, semantic HTML, keyboard flows, reduced-motion support, labels not placeholders.
7. Polish is in the details: optical spacing (tighten display headings), consistent icon stroke width, aligned baselines, no orphaned labels, real content not lorem ipsum, subtle transitions (120–240ms), purposeful micro-interactions, empty states with a next step.
8. Avoid the template look: no default-color Tailwind purple-on-white hero, no emoji as icons, no three identical feature cards with generic line icons, no gratuitous gradients/glassmorphism. Give it a distinct type pairing, a considered neutral tint and one memorable detail.
Use ui_guide with a topic for specifics. Topics: tokens, typography, color, layout, components, motion, accessibility, landing, dashboard, forms, empty-states, dark-mode, copy.`,
  },
  tokens: {
    title: 'Design tokens',
    body: `Define semantic tokens, not raw values, in one place (CSS custom properties / theme file):
- Surfaces: --bg, --surface, --surface-2, --overlay; --border, --border-strong. Derive surfaces by tinting neutral toward the brand hue (2–8% saturation), never flat gray.
- Text: --text, --text-muted (still ≥ 4.5:1 on bg), --text-subtle (decorative only), --text-inverse.
- Brand: --primary (buttons/links), --primary-hover, --primary-fg (text on primary, auto-pick near-white/near-black by contrast), --accent (highlights, charts), --ring (focus ring, 2px offset 2px).
- Status: --success, --warning, --danger, --info each with a soft background (-bg) and border (-border) variant for badges/alerts; never encode meaning by color alone (add icon or text).
- Type: --font-sans, --font-mono, --font-display (optional); scale as rem steps: 12/13 (caption), 14 (body-sm), 16 (body), 18 (lead), 22/24 (h3), 30/32 (h2), 44/48 (h1), 60+ (display); line-height 1.5–1.65 body, 1.1–1.2 display; letter-spacing −0.01 to −0.03em on display sizes.
- Space: 4, 8, 12, 16, 24, 32, 48, 64, 96 (px). Use padding inside cards, gaps between, not arbitrary margins.
- Radius: --radius-sm 6, --radius-md 10, --radius-lg 16, --radius-full 999px. One family per product; pills for tags/buttons only if intentional.
- Elevation: 3 levels max, tinted shadows (use the hue, e.g. rgb(15 23 42 / .08)), focus ring is not a shadow.
- Motion: --ease-out cubic-bezier(.2,.8,.2,1), --dur-fast 120ms, --dur 200ms, --dur-slow 320ms; respect prefers-reduced-motion.
- Z-index scale: sticky 10, dropdown 100, modal 1000, toast 1100.
Deliver tokens as CSS variables plus a small theme object; keep dark theme as a token override, not per-component conditionals.`,
  },
  typography: {
    title: 'Typography',
    body: `- Pair with intent: one geometric/neo-grotesque sans for UI (Inter, Geist, Manrope, DM Sans, Plus Jakarta Sans) + optional expressive display serif (Fraunces, Instrument Serif, Playfair Display, Newsreader) for marketing headlines; mono (JetBrains Mono, IBM Plex Mono) for code/data. Use font_search to find candidates.
- Scale with contrast: body 15–17px, line-height 1.55–1.65; headings line-height 1.1–1.25 with negative tracking; limit to 5–6 sizes and 2–3 weights (400 body, 500 UI labels, 600–700 headings). Avoid 300 light weights for body text.
- Measure: 55–75 characters per line (~65ch max-width) for prose; don't stretch paragraphs across full-width cards.
- Align: left-align body text; center only short hero blocks. Tabular numerals (font-variant-numeric: tabular-nums) for tables, metrics, prices, timers.
- Case: sentence case for headings, buttons and labels (easier to scan, less shouty). Uppercase only for tiny eyebrow labels with letter-spacing 0.06–0.12em.
- Hierarchy: differentiate with size + weight + color + space together, not underline/bold soup. H1 is the promise; subtitle earns the click; labels are concise.
- Orphans & widows: use text-wrap: balance on headings and pretty on paragraphs.
- Web fonts: preconnect to fonts.googleapis.com/fonts.gstatic.com; load only needed weights; font-display: swap; define fallback stacks.`,
  },
  color: {
    title: 'Color',
    body: `- Build a palette with roles: neutral (9–11 steps tinted by hue), primary (9 steps), optional accent, and semantic status. WCAG: body text ≥ 4.5:1, large text (24px+ or 18.66px bold) ≥ 3:1, UI components/borders ≥ 3:1 against adjacent colors. Use color_tool to generate scales and verify contrast.
- 60-30-10: ~60% neutral surfaces, ~30% secondary/structural color, ~10% accent for actions and focus. Saturation is a hierarchy tool: reserve the most vivid color for the primary action.
- Dark theme: avoid #000 background (use #0B1020..#101418 range, slightly tinted); surfaces get LIGHTER as elevation rises; desaturate primary slightly and avoid pure white text (use #E6EAF2..#F5F7FA); check every pair again — contrast rules are identical.
- Gradients: subtle, hue-adjacent, low-contrast; never purple-on-white "AI default". Prefer a solid confident primary or a tinted mesh for hero depth with accessible text overlay.
- Charts: 6–8 categorical hues progressions uniform in lightness; repeat with patterns/labels; sequential ramps single-hue; colorblind-safe (avoid red/green pairs alone).
- Semantic: success green (not neon), warning amber, danger red, info blue; always pair with icon/text. Error text on light bg needs 4.5:1 (use a darker shade than the fill).
- Shadows/borders: prefer 1px hairline borders + soft low-opacity tinted shadow over heavy black shadows; dark themes use borders more than shadows.`,
  },
  layout: {
    title: 'Layout & spacing',
    body: `- Grid: 12-column desktop (max-width 1120–1280px, gutters 24px, page margin 24–40px), 8-col tablet, single column mobile (16–20px margins). Use CSS grid/flex with gap, not margins, for spacing siblings.
- Rhythm: 8pt spacing; section vertical rhythm 64–128px desktop, 40–64px mobile; tighter inside components (8–16), looser between groups (24–48), generous around hero/sections.
- Macro hierarchy: hero (5-second clarity: headline, subhead, primary CTA, proof) → social proof → value sections → details → final CTA. Vary section density (not five equal stacked blocks); alternate full-bleed tinted bands.
- App shells: persistent sidebar 240–280px (collapsible) + topbar (breadcrumb, search ⌘K, actions, avatar) + content. Content max-width 1200–1440 for dashboards, 720–840 for readable text views. Sticky headers only when useful.
- Whitespace is a feature: if it feels crowded, remove elements or spacing not font size. Keep one clear focal point per viewport (above the fold).
- Responsive: design mobile 375, tablet 768, desktop 1280, wide 1536; avoid horizontal scroll; touch targets ≥ 44px; stack multi-column → single; test long words/labels.
- Alignment: shared left edges; baseline-align mixed text/icon rows; optical adjustments for circular icons/logos.`,
  },
  components: {
    title: 'Component craft',
    body: `- Buttons: 3 variants max (primary solid, secondary outline/tonal, ghost/tertiary), 2–3 sizes (sm 32–34, md 40, lg 48), radius matching tokens, 12–16px horizontal padding, icon gap 8px, consistent icon size 16/18/20. States: hover (slight darken/elevate), active (pressed scale .98), focus-visible (2px ring + 2px offset), disabled (reduced opacity, no pointer), loading (spinner replaces label, width preserved). One primary per view.
- Inputs: label above (not placeholder-only), helper text, error text with icon + aria-describedby; 40–44px height, 10–12px padding, subtle border → primary border on focus + ring; inline validation on blur/submit, not on every keystroke.
- Cards: 1px border + 16–24px padding, radius from tokens, hover lift only when clickable; avoid card-in-card nesting; use them for grouping, not as the default for everything.
- Tables: row height 44–52px, sticky header, right-align numbers, tabular-nums, zebra or hairlines (not both), sortable indicators, empty state, pagination or virtualisation, horizontal scroll container on mobile.
- Modals/drawers: max-width 480–640px, title + close, focus trap, Esc closes, return focus, scroll inside body, sticky footer actions (primary right). Prefer inline expansion/sheets over modal for small tasks.
- Navigation: clear current-state indicator (tone/underline), consistent order, ≤ 7 top-level items; mobile bottom nav 3–5 items or hamburger drawer.
- Badges/status: soft tinted background + darker text + optional dot; don't rely on color alone. Tooltips for icon-only buttons; toasts top-right/bottom-center, auto-dismiss 4–5s with action, aria-live.
- Icons: one family (Lucide / Phosphor / Tabler), 1.5–2px stroke, sizes 16/20/24, aligned to text cap height; never mix families or use emoji as UI icons. Use icon_search.`,
  },
  motion: {
    title: 'Motion',
    body: `- Purpose: orient (where things came from), confirm (action worked), or delight (one signature moment). Everything else: none.
- Timing: 120–160ms micro (hover, button press), 180–240ms standard (dropdowns, toggles, tooltips), 280–360ms macro (modals, page transitions, drawers); exits ~75% of enter duration. Easing: ease-out for enters (cubic-bezier(.2,.8,.2,1)), ease-in for exits, spring only for playful drag/gesture moments.
- Transform + opacity only (GPU-friendly); animate height via grid-template-rows or max-height with care; avoid animating layout properties.
- Entrance reveals: stagger 40–60ms, translateY 8–16px + fade, once per view; scroll-triggered reveals subtle and rare (not every section flying in).
- Loading: skeletons that mirror final layout (not generic spinners for page content), progress for >1s tasks, optimistic UI for instant actions with rollback on error; never block the whole screen for a small save.
- Respect prefers-reduced-motion: replace movement with cross-fades or instant state changes. No auto-playing videos with sound; pause controls for anything > 5s.
- Micro-interactions: button press feedback, checkmark draw-in on success, number count-up sparingly, subtle hover lift 1–2px with shadow on cards. Keep a consistent motion vocabulary.`,
  },
  accessibility: {
    title: 'Accessibility checklist (WCAG 2.2 AA)',
    body: `- Contrast: text 4.5:1 (large ≥ 24px or ≥ 18.66px bold: 3:1); UI boundaries and focus indicators 3:1; placeholder text also counts as text. Verify with color_tool.
- Keyboard: every interactive element reachable in logical order; visible focus-visible ring (2px solid primary/accent + 2px offset, never outline:none without replacement); Esc closes dialogs/menus; modals trap focus and restore it; skip-to-content link; no keyboard traps.
- Semantics: real <button>, <a href>, <nav>, <main>, <header>, <label for>, heading order h1→h2→h3 without skips; ARIA only when native semantics are insufficient; alt text for informative images, alt="" for decorative; icon-only buttons get aria-label.
- Forms: labels always visible, error summary and per-field messages linked via aria-describedby, aria-invalid, required marked in text (not just color); group radios in fieldset/legend; don't disable submit — explain errors.
- Motion & media: prefers-reduced-motion; no flashing > 3Hz; captions for video; autoplay off by default.
- Targets & zoom: touch targets ≥ 24×24 CSS px minimum (44 recommended); layout reflows at 320px width and 200% zoom without horizontal scrolling; text spacing overridable (no fixed-height text containers).
- Dynamic content: live regions (role="status" / aria-live="polite") for toasts, async results, errors; loading states announced.
- Content: plain language, descriptive link text (not "click here"), no meaning by color alone (use icon + text), consistent navigation and help.`,
  },
  landing: {
    title: 'Landing page recipe',
    body: `Structure (top to bottom):
1. Nav: logo, 4–5 links, one primary CTA; sticky with backdrop blur + hairline border after scroll; mobile: logo + CTA (+ menu).
2. Hero: eyebrow (optional, small caps), H1 with a concrete promise (outcome + audience, ≤ 10 words), 1–2 line subhead, primary CTA + secondary text link, tiny trust line ("No credit card · 2-min setup"). Visual on right/behind: real product UI screenshot or a distinctive illustration — not a generic gradient blob. Asymmetric split (text 55% / visual 45%) or centered editorial composition; one signature detail (bold display serif, oversized stat, grid motif, tinted band).
3. Social proof: logo strip (grayscale, hover color) or one metric band (3–4 big numbers with labels) or a single strong quote with real name/role/photo.
4. Problem → solution: 2-column or narrative; 3 steps "How it works" with numbered cards (avoid three identical icon cards — vary layout or use a stepper).
5. Features: bento grid (2–3 sizes) with real UI fragments per feature; each card has a short title + 1 sentence + visual; max 6 items.
6. Testimonials (1–3) + metrics; objection handling FAQ (details/summary accordion, 5–7 questions).
7. Final CTA band on tinted/dark surface with single action; footer with columns, legal, social.
Craft: consistent section padding (96px desktop / 56px mobile), max 2 fonts, one accent, real copy (no lorem), custom 404 and favicon, OG image, meta description, light/dark intentional.`,
  },
  dashboard: {
    title: 'Dashboard recipe',
    body: `- Layout: left sidebar (nav with sections, workspace switcher, user menu at bottom) + topbar (page title/breadcrumb, date-range or filters, search, primary action) + content grid. Content max-width ~1440px, 12-col grid, 16–24px gutters.
- Above the fold: 3–5 KPI tiles (label, big value tabular-nums, delta with arrow+color+sign, sparkline optional, comparison period). Then one primary chart (trend over time) + secondary charts; put detail tables below.
- Charts: one message per chart (title states the insight), direct labels, minimal gridlines, muted axes, single accent for the series of interest, legend only when >2 series; consistent time range; loading skeletons matching chart size; empty and error states per widget.
- Tables: filters in a toolbar (search, segmented filters, column visibility), row actions on hover, batch selection with contextual action bar, density comfortable, sticky header, pagination ("Showing 1–25 of 1,204"), empty state with clear CTA, export.
- Density: 8px inner rhythm, hairline separators, subtle zebra or hover highlight (not both); cards only to group logical units, not every metric.
- Interaction: URL state for filters/tabs (shareable), optimistic updates, keyboard shortcut for search (⌘K), skeletons not spinners, non-blocking toasts. Responsive: sidebar collapses to icons/drawer < 1024px; KPI tiles 2-up mobile; tables horizontal scroll with frozen first column.`,
  },
  forms: {
    title: 'Forms & onboarding',
    body: `- One column, top-to-bottom; group related fields in fieldsets with a short legend; progress indicator for multi-step (≤ 5 steps) with back navigation and preserved input.
- Labels above inputs (left-aligned), optional marker only if most fields are required (else mark "optional"); helper text beneath; no placeholder-as-label.
- Input types: email/tel/number/date/url, inputmode, autocomplete (name, email, one-time-code, cc-number...), spellcheck off for IDs; sensible defaults; prefer selects/radios/segmented controls for ≤ 5 choices, combobox for longer lists.
- Validation: on blur + on submit; inline error text with icon + aria-describedby; error summary at top on submit; don't clear the form; never lose data on error; show success clearly (check + next step).
- Flow: ask the fewest fields first (email or SSO), progressive disclosure, smart defaults, skip/demo option, clear value proposition beside the form; password field with show/hide toggle and strength hints, not rules list.
- Accessibility: fieldset/legend for groups, explicit labels, keyboard operable custom controls (or native), focus first invalid field, aria-live for async status.
- Polish: 40–44px inputs, 16px font on mobile (prevents iOS zoom), generous spacing (16–24px between fields), primary button full-width on mobile, loading state on submit with disabled button.`,
  },
  emptyStates: {
    title: 'Empty, loading, error & edge states',
    body: `- Empty (first run): illustration or simple icon, clear title ("No projects yet"), one sentence of value, primary action button + optional secondary link ("Browse templates"). Keep it in the same layout position as content; never just blank space.
- Empty (filtered): "No results for ..." + clear-filters action + suggestion (check spelling, widen date range); preserve the toolbar so users can recover.
- Loading: skeletons for structural content (cards/tables/charts), spinners only for inline actions (<400ms show nothing; >400ms skeleton; >10s progress with status text); keep layout stable to avoid shifts (reserve heights).
- Errors: explain what happened in plain words, what to do next, and offer retry; inline errors near the failure; full-page errors with a contact/help link; never show raw stack traces or codes alone; preserve user input.
- Partial / permission states: explain access needed and who to ask; read-only views marked clearly.
- Long content: truncate with tooltip or expandable rows, wrap safely (overflow-wrap:anywhere for URLs/IDs), test 100+ char names in buttons/nav/avatars; initials fallback for missing avatars.
- Offline/timeout: banner + retry, optimistic state reconciled on reconnect.`,
  },
  darkMode: {
    title: 'Dark mode',
    body: `- Design dark natively, not by inverting: bg around #0B0F14–#12151C, elevated surfaces progressively lighter (#161B24, #1D2330), borders rgba(255,255,255,.08–.14).
- Text: primary #E6EAF2–#F5F7FA (not #FFF), muted ≥ 65% opacity and still ≥ 4.5:1 on the surface it sits on; never gray-on-gray below 4.5:1.
- Color: reduce saturation of bright fills ~10–15% and lighten for contrast; primary/accent may need a lighter step on dark; shadows barely read, use hairline borders + subtle inner highlight (inset 0 1px 0 rgba(255,255,255,.04)); status colors need dark-surface variants (e.g. #4ADE80, #FBBF24, #F87171).
- Elevation: overlay = lighter surface + stronger border + backdrop blur; popovers get a 1px border and soft shadow; avoid pure black shadows.
- Images/illustrations/code: provide dark variants or dim slightly; syntax themes matched; charts recolored with the dark palette.
- Implementation: CSS custom properties on :root and [data-theme="dark"] (or prefers-color-scheme), <meta name="color-scheme" content="dark light">, theme toggle persisted; avoid flash of wrong theme by setting the attribute early in <head>.
- Verify with color_tool every text/surface pair in both themes.`,
  },
  copy: {
    title: 'Product copy & microcopy',
    body: `- Voice: confident, plain, specific. Lead with the user's outcome; cut adverbs and hype ("powerful, seamless, revolutionary"). Use second person ("you"), active verbs, sentence case.
- Headlines: concrete promise + audience + differentiator; avoid vague abstractions; keep ≤ 10 words. Subheads 15–25 words with proof or mechanism.
- Buttons: verb + object ("Start free trial", "Save changes", "Create invoice"), not "Submit" / "OK"; loading state "Saving…"; destructive buttons name the action ("Delete project") and confirm irreversibly with consequences.
- Errors: what happened + why + what to do; no blame, no codes alone, no "Oops" unless brand voice; example: "We couldn't load your invoices. Check your connection and try again."
- Empty states: say what will appear here and the one action to start.
- Labels: nouns and verbs users know (industry-native), not internal jargon; keep consistent across nav/buttons/headings.
- Numbers/dates: localize; "3 minutes ago" + absolute on hover; clear units and currency. Use real names and believable data in demos.`,
  },
};

const UI_ALIASES: Record<string, string> = {
  design: 'overview', intro: 'overview', tips: 'overview', playbook: 'overview', guide: 'overview',
  token: 'tokens', variables: 'tokens', spacing: 'tokens', theme: 'tokens', css: 'tokens',
  type: 'typography', fonts: 'typography', font: 'typography', text: 'typography',
  colours: 'color', palette: 'color', contrast: 'color', colorpalette: 'color',
  grid: 'layout', responsive: 'layout', structure: 'layout', page: 'layout',
  component: 'components', buttons: 'components', button: 'components', cards: 'components', tables: 'components', table: 'components', inputs: 'components', modal: 'components', icons: 'components',
  animation: 'motion', animations: 'motion', transitions: 'motion', microinteractions: 'motion',
  a11y: 'accessibility', wcag: 'accessibility', aria: 'accessibility', keyboard: 'accessibility',
  hero: 'landing', landingpage: 'landing', marketing: 'landing', website: 'landing', pricing: 'landing',
  dashboards: 'dashboard', analytics: 'dashboard', charts: 'dashboard', admin: 'dashboard',
  form: 'forms', input: 'forms', onboarding: 'forms', signup: 'forms', login: 'forms', validation: 'forms',
  empty: 'emptyStates', emptystate: 'emptyStates', loading: 'emptyStates', error: 'emptyStates', skeleton: 'emptyStates', states: 'emptyStates',
  dark: 'darkMode', darktheme: 'darkMode', themeing: 'darkMode',
  content: 'copy', microcopy: 'copy', writing: 'copy', messaging: 'copy', text_copy: 'copy',
};

interface GuideArgs {
  topic?: string;
  query?: string;
}

export const uiGuideTool: ToolDef<GuideArgs> = {
  name: 'ui_guide',
  description:
    'Curated playbook for producing top-notch user interfaces, written for an AI building UI code. Pass "topic" (overview, tokens, typography, color, layout, components, motion, accessibility, landing, dashboard, forms, emptyStates, darkMode, copy) for concrete rules, or "query" to search across all topics (e.g. "focus ring", "skeleton", "hero"). Local, no network. Combine with color_tool, font_search and icon_search when generating UI.',
  parameters: {
    type: 'object',
    properties: {
      topic: { type: 'string', description: 'Topic to read (e.g. tokens, typography, color, layout, components, motion, accessibility, landing, dashboard, forms, emptyStates, darkMode, copy).' },
      query: { type: 'string', description: 'Keywords to search across all UI topics.' },
    },
  },
  kind: 'read',
  confirm: false,
  summarize: (a) => String(a.topic ?? a.query ?? 'overview').slice(0, 40),
  async execute(args) {
    if (typeof args.topic === 'string' && args.topic.trim()) {
      const n = args.topic.trim().toLowerCase().replace(/[\s_-]+/g, '');
      const keys = Object.keys(UI_TOPICS);
      let key = keys.find((k) => k.toLowerCase() === n);
      if (!key) key = keys.find((k) => k.toLowerCase().includes(n) || UI_TOPICS[k].title.toLowerCase().includes(n));
      if (!key) key = UI_ALIASES[n];
      if (key && UI_TOPICS[key]) {
        return { content: `${UI_TOPICS[key].title} [topic: ${key}]\n\n${UI_TOPICS[key].body}`, display: `ui_guide · ${key}`, ok: true };
      }
      if (typeof args.query !== 'string') {
        return { content: `Unknown topic "${args.topic}". Available topics: ${keys.join(', ')}.`, display: `ui_guide · unknown topic`, ok: false };
      }
    }
    if (typeof args.query === 'string' && args.query.trim()) {
      const words = args.query.toLowerCase().split(/\s+/).filter((w) => w.length > 2);
      const hits: Array<{ key: string; title: string; lines: string[]; score: number }> = [];
      for (const [key, topic] of Object.entries(UI_TOPICS)) {
        const scored = topic.body
          .split('\n')
          .map((line) => ({ line, s: words.reduce((acc, w) => acc + (line.toLowerCase().includes(w) ? 1 : 0), 0) }))
          .filter((x) => x.s > 0)
          .sort((a, b) => b.s - a.s);
        if (scored.length) hits.push({ key, title: topic.title, lines: scored.slice(0, 12).map((x) => x.line), score: scored.reduce((a, b) => a + b.s, 0) });
      }
      hits.sort((a, b) => b.score - a.score);
      if (!hits.length) return { content: `No UI topics match "${args.query}". Topics: ${Object.keys(UI_TOPICS).join(', ')}.`, display: `ui_guide · 0 matches`, ok: false };
      const body = hits.slice(0, 4).map((h) => `## ${h.title} [topic: ${h.key}]\n${h.lines.map((l) => `  ${l}`).join('\n')}`).join('\n\n');
      return { content: `UI playbook matches for "${args.query}":\n\n${body}`, display: `ui_guide · "${args.query.slice(0, 40)}"`, ok: true };
    }
    return { content: `${UI_TOPICS.overview.title}\n\n${UI_TOPICS.overview.body}`, display: 'ui_guide · overview', ok: true };
  },
};

// ===========================================================================
// color_tool
// ===========================================================================

export interface Rgb {
  r: number;
  g: number;
  b: number;
}

export function parseHex(input: string): Rgb {
  const s = String(input ?? '').trim().replace(/^#/, '');
  if (/^[0-9a-fA-F]{3}$/.test(s)) {
    return { r: parseInt(s[0] + s[0], 16), g: parseInt(s[1] + s[1], 16), b: parseInt(s[2] + s[2], 16) };
  }
  if (/^[0-9a-fA-F]{6}$/.test(s)) {
    return { r: parseInt(s.slice(0, 2), 16), g: parseInt(s.slice(2, 4), 16), b: parseInt(s.slice(4, 6), 16) };
  }
  throw new ToolError(`"${input}" is not a hex colour (#rgb or #rrggbb).`);
}

export function toHex({ r, g, b }: Rgb): string {
  const h = (n: number): string => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0');
  return `#${h(r)}${h(g)}${h(b)}`;
}

export function rgbToHsl({ r, g, b }: Rgb): { h: number; s: number; l: number } {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const l = (max + min) / 2;
  let h = 0;
  let s = 0;
  const d = max - min;
  if (d !== 0) {
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    if (max === rn) h = ((gn - bn) / d + (gn < bn ? 6 : 0)) / 6;
    else if (max === gn) h = ((bn - rn) / d + 2) / 6;
    else h = ((rn - gn) / d + 4) / 6;
  }
  return { h: h * 360, s, l };
}

export function hslToRgb(h: number, s: number, l: number): Rgb {
  const hh = (((h % 360) + 360) % 360) / 360;
  const ss = Math.max(0, Math.min(1, s));
  const ll = Math.max(0, Math.min(1, l));
  if (ss === 0) {
    const v = Math.round(ll * 255);
    return { r: v, g: v, b: v };
  }
  const q = ll < 0.5 ? ll * (1 + ss) : ll + ss - ll * ss;
  const p = 2 * ll - q;
  const hue = (t: number): number => {
    let tt = t;
    if (tt < 0) tt += 1;
    if (tt > 1) tt -= 1;
    if (tt < 1 / 6) return p + (q - p) * 6 * tt;
    if (tt < 1 / 2) return q;
    if (tt < 2 / 3) return p + (q - p) * (2 / 3 - tt) * 6;
    return p;
  };
  return { r: Math.round(hue(hh + 1 / 3) * 255), g: Math.round(hue(hh) * 255), b: Math.round(hue(hh - 1 / 3) * 255) };
}

export function luminance(c: Rgb): number {
  const ch = (v: number): number => {
    const x = v / 255;
    return x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * ch(c.r) + 0.7152 * ch(c.g) + 0.0722 * ch(c.b);
}

export function contrastRatio(a: Rgb, b: Rgb): number {
  const la = luminance(a);
  const lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

const SCALE_L = [0.97, 0.945, 0.88, 0.80, 0.70, 0.60, 0.50, 0.415, 0.335, 0.26, 0.19];
const SCALE_KEYS = [50, 100, 200, 300, 400, 500, 600, 700, 800, 900, 950];

export function buildScale(base: Rgb): Array<{ step: number; hex: string; onWhite: number; onBlack: number }> {
  const hsl = rgbToHsl(base);
  return SCALE_KEYS.map((step, i) => {
    const l = SCALE_L[i];
    // Slightly tame saturation at the very light and very dark ends.
    const extreme = Math.abs(l - hsl.l);
    const s = Math.max(0.05, hsl.s * (extreme > 0.35 ? 0.85 : 1));
    const rgb = hslToRgb(hsl.h, s, l);
    return { step, hex: toHex(rgb), onWhite: Number(contrastRatio(rgb, { r: 255, g: 255, b: 255 }).toFixed(2)), onBlack: Number(contrastRatio(rgb, { r: 11, g: 15, b: 25 }).toFixed(2)) };
  });
}

export function nearestAccessible(fg: Rgb, bg: Rgb, target: number): { hex: string; ratio: number; direction: 'lighter' | 'darker' | 'unchanged' } {
  const cur = contrastRatio(fg, bg);
  if (cur >= target) return { hex: toHex(fg), ratio: Number(cur.toFixed(2)), direction: 'unchanged' };
  const hsl = rgbToHsl(fg);
  const bgL = rgbToHsl(bg).l;
  // Move away from the background lightness.
  const dir = bgL > 0.5 ? -1 : 1;
  let lo = 0;
  let hi = 1;
  let best: { hex: string; ratio: number } | null = null;
  for (let i = 0; i < 24; i++) {
    const mid = (lo + hi) / 2;
    const l = Math.max(0, Math.min(1, hsl.l + dir * mid));
    const cand = hslToRgb(hsl.h, hsl.s, l);
    const r = contrastRatio(cand, bg);
    if (r >= target) {
      best = { hex: toHex(cand), ratio: Number(r.toFixed(2)) };
      hi = mid;
    } else {
      lo = mid;
    }
  }
  if (!best) {
    const white = contrastRatio({ r: 255, g: 255, b: 255 }, bg);
    const black = contrastRatio({ r: 0, g: 0, b: 0 }, bg);
    return white >= black
      ? { hex: '#ffffff', ratio: Number(white.toFixed(2)), direction: 'lighter' }
      : { hex: '#000000', ratio: Number(black.toFixed(2)), direction: 'darker' };
  }
  return { ...best, direction: dir < 0 ? 'darker' : 'lighter' };
}

function pickOn(bg: Rgb): string {
  const white = contrastRatio(bg, { r: 255, g: 255, b: 255 });
  const dark = contrastRatio(bg, { r: 12, g: 16, b: 24 });
  return white >= dark ? '#ffffff' : '#0c1018';
}

export function buildPalette(base: Rgb, scheme: string, mode: 'dark' | 'light'): Array<[string, string]> {
  const h = rgbToHsl(base);
  const rot = (deg: number): Rgb => hslToRgb(h.h + deg, Math.min(0.95, h.s * 0.95), mode === 'dark' ? Math.max(0.55, Math.min(0.68, h.l)) : Math.max(0.38, Math.min(0.5, h.l)));
  const accents: Record<string, Array<[string, Rgb]>> = {
    analogous: [['primary', rot(0)], ['accent', rot(30)], ['accent-2', rot(-30)]],
    complementary: [['primary', rot(0)], ['accent', rot(180)]],
    triadic: [['primary', rot(0)], ['accent', rot(120)], ['accent-2', rot(240)]],
    split: [['primary', rot(0)], ['accent', rot(150)], ['accent-2', rot(210)]],
    tetradic: [['primary', rot(0)], ['accent', rot(90)], ['accent-2', rot(180)], ['accent-3', rot(270)]],
    monochrome: [['primary', rot(0)]],
  };
  if (!accents[scheme]) throw new ToolError(`scheme must be one of: ${Object.keys(accents).join(', ')}.`);
  const dark = mode === 'dark';
  const bg = dark ? hslToRgb(h.h, Math.min(0.22, h.s * 0.35), 0.065) : hslToRgb(h.h, Math.min(0.25, h.s * 0.3), 0.985);
  const surface = dark ? hslToRgb(h.h, Math.min(0.2, h.s * 0.32), 0.105) : { r: 255, g: 255, b: 255 };
  const surface2 = dark ? hslToRgb(h.h, Math.min(0.18, h.s * 0.3), 0.145) : hslToRgb(h.h, Math.min(0.25, h.s * 0.3), 0.955);
  const border = dark ? hslToRgb(h.h, Math.min(0.16, h.s * 0.25), 0.24) : hslToRgb(h.h, Math.min(0.18, h.s * 0.25), 0.87);
  const text = dark ? hslToRgb(h.h, 0.15, 0.94) : hslToRgb(h.h, 0.25, 0.13);
  const muted = dark ? hslToRgb(h.h, 0.1, 0.68) : hslToRgb(h.h, 0.1, 0.42);
  const ring = rot(0);
  const tokens: Array<[string, string]> = [
    ['bg', toHex(bg)],
    ['surface', toHex(surface)],
    ['surface-2', toHex(surface2)],
    ['border', toHex(border)],
    ['text', toHex(text)],
    ['text-muted', toHex(muted)],
    ...accents[scheme].map(([k, v]) => [k, toHex(v)] as [string, string]),
    ['primary-fg', pickOn(accents[scheme][0][1])],
    ['ring', toHex(ring)],
    ['success', dark ? '#4ade80' : '#15803d'],
    ['warning', dark ? '#fbbf24' : '#b45309'],
    ['danger', dark ? '#f87171' : '#b91c1c'],
    ['info', dark ? '#60a5fa' : '#1d4ed8'],
  ];
  return tokens;
}

interface ColorArgs {
  action: 'scale' | 'contrast' | 'fix' | 'palette';
  color?: string;
  fg?: string;
  bg?: string;
  base?: string;
  scheme?: string;
  mode?: string;
  target?: number;
}

export const colorTool: ToolDef<ColorArgs> = {
  name: 'color_tool',
  description:
    'Deterministic colour utilities for UI work (local, no network). action "scale" (color: #hex) builds a 50–950 tint scale with contrast against white and near-black; "contrast" (fg, bg) gives the WCAG ratio and AA/AAA pass for normal and large text; "fix" (fg, bg, target?) returns the nearest lighter/darker version of fg that meets the target ratio (default 4.5); "palette" (base, scheme: analogous|complementary|triadic|split|tetradic|monochrome, mode: dark|light) returns semantic tokens (bg, surface, text, muted, primary, accent, status) with a contrast report.',
  parameters: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['scale', 'contrast', 'fix', 'palette'] },
      color: { type: 'string', description: 'Base colour for scale (#rrggbb).' },
      fg: { type: 'string', description: 'Foreground colour for contrast/fix.' },
      bg: { type: 'string', description: 'Background colour for contrast/fix.' },
      base: { type: 'string', description: 'Base brand colour for palette.' },
      scheme: { type: 'string', description: 'Palette harmony scheme.' },
      mode: { type: 'string', enum: ['dark', 'light'], description: 'Palette surface mode (default dark).' },
      target: { type: 'number', description: 'Target contrast ratio for fix (default 4.5).' },
    },
    required: ['action'],
  },
  kind: 'read',
  confirm: false,
  summarize: (a) => `${a.action} ${a.color ?? a.fg ?? a.base ?? ''}`.trim(),
  async execute(args) {
    const action = args.action;
    if (action === 'scale') {
      if (!args.color) throw new ToolError('scale requires "color".');
      const base = parseHex(args.color);
      const rows = buildScale(base);
      const lines = rows.map((r) => `${String(r.step).padEnd(4)} ${r.hex}  on white ${r.onWhite.toFixed(2)}  on #0b0f19 ${r.onBlack.toFixed(2)}`);
      return {
        content: `Tint scale for ${toHex(base)} (hex · contrast vs white · vs dark bg):\n${lines.join('\n')}\n\nUse 600–700 for text/buttons on light, 300–400 for text/accents on dark; verify in context.`,
        display: `color_tool · scale ${toHex(base)}`,
        ok: true,
      };
    }
    if (action === 'contrast' || action === 'fix') {
      if (!args.fg || !args.bg) throw new ToolError(`${action} requires "fg" and "bg".`);
      const fg = parseHex(args.fg);
      const bg = parseHex(args.bg);
      const ratio = contrastRatio(fg, bg);
      if (action === 'contrast') {
        const r = Number(ratio.toFixed(2));
        const verdict = (min: number): string => (ratio >= min ? 'PASS' : 'FAIL');
        return {
          content: `Contrast ${toHex(fg)} on ${toHex(bg)}: ${r}:1\n  AA normal text (≥4.5): ${verdict(4.5)}\n  AA large text (≥3): ${verdict(3)}\n  AAA normal text (≥7): ${verdict(7)}\n  AAA large text (≥4.5): ${verdict(4.5)}`,
          display: `color_tool · contrast ${r}:1`,
          ok: true,
        };
      }
      const target = Math.max(1, Math.min(21, Number(args.target) || 4.5));
      const fix = nearestAccessible(fg, bg, target);
      return {
        content: `Contrast ${toHex(fg)} on ${toHex(bg)}: ${ratio.toFixed(2)}:1.\nNearest ${fix.direction} colour meeting ${target}:1 → ${fix.hex} (${fix.ratio}:1)`,
        display: `color_tool · fix ${toHex(fg)} → ${fix.hex}`,
        ok: true,
      };
    }
    if (action === 'palette') {
      if (!args.base) throw new ToolError('palette requires "base" (hex colour).');
      const base = parseHex(args.base);
      const scheme = (args.scheme ?? 'analogous').toLowerCase();
      const mode = args.mode === 'light' ? 'light' : 'dark';
      const tokens = buildPalette(base, scheme, mode);
      const get = (k: string): string => tokens.find(([n]) => n === k)?.[1] ?? '#000000';
      const bg = parseHex(get('bg'));
      const surface = parseHex(get('surface'));
      const text = parseHex(get('text'));
      const muted = parseHex(get('text-muted'));
      const primary = parseHex(get('primary'));
      const primaryFg = parseHex(get('primary-fg'));
      const checks = [
        ['text on bg', contrastRatio(text, bg), 4.5],
        ['text on surface', contrastRatio(text, surface), 4.5],
        ['muted on bg', contrastRatio(muted, bg), 4.5],
        ['primary-fg on primary', contrastRatio(primaryFg, primary), 4.5],
        ['border vs surface', contrastRatio(parseHex(get('border')), surface), 1.5],
      ] as Array<[string, number, number]>;
      const tokenLines = tokens.map(([k, v]) => `  --color-${k}: ${v};`);
      const checkLines = checks.map(([n, r, min]) => `  ${n}: ${r.toFixed(2)}:1 ${r >= min ? 'PASS' : 'LOW'}`);
      return {
        content: `Semantic palette from ${toHex(base)} · scheme ${scheme} · ${mode}\n${tokenLines.join('\n')}\n\nContrast checks:\n${checkLines.join('\n')}`,
        display: `color_tool · palette ${scheme} ${mode}`,
        ok: true,
      };
    }
    throw new ToolError('action must be one of: scale, contrast, fix, palette.');
  },
};

// ===========================================================================
// font_search (Google Fonts metadata, cached)
// ===========================================================================

interface FontMeta {
  family: string;
  category: string;
  fonts: Record<string, unknown>;
  subsets: string[];
  designers: string[];
  popularity?: number;
  axes?: Array<{ tag?: string }>;
}

let fontsCache: { at: number; list: FontMeta[] } | null = null;
const FONTS_URL = 'https://fonts.google.com/metadata/fonts';

async function loadFonts(signal?: AbortSignal): Promise<FontMeta[]> {
  if (fontsCache && Date.now() - fontsCache.at < 24 * 3600 * 1000) return fontsCache.list;
  const { text } = await fetchText(FONTS_URL, { signal, timeoutMs: 30_000, headers: { Accept: 'application/json' } });
  const jsonText = text.replace(/^\)\]\}'?\s*\n?/, '');
  let parsed: { familyMetadataList?: FontMeta[] };
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    throw new ToolError('Google Fonts metadata could not be parsed.');
  }
  const list = parsed.familyMetadataList ?? [];
  fontsCache = { at: Date.now(), list };
  return list;
}

function fontWeights(f: FontMeta): string[] {
  const keys = Object.keys(f.fonts ?? {});
  const w = [...new Set(keys.map((k) => k.replace(/i$/, '')))].sort((a, b) => Number(a) - Number(b));
  return w;
}

interface FontArgs {
  query?: string;
  category?: string;
  max_results?: number;
}

export const fontSearchTool: ToolDef<FontArgs> = {
  name: 'font_search',
  description:
    'Search the Google Fonts catalogue (metadata cached from fonts.google.com; no API key). Filter by name/designer text (query) and/or category (sans, serif, mono, display, handwriting). Returns family, category, available weights, designers, popularity rank and a ready-to-paste CSS @import URL. Read-only and automatic.',
  parameters: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'Text to match in the family name or designers (optional).' },
      category: { type: 'string', description: 'sans | serif | mono | display | handwriting (optional).' },
      max_results: { type: 'integer', description: 'Maximum fonts to return (1–12, default 6).' },
    },
  },
  kind: 'read',
  confirm: false,
  summarize: (a) => `${a.query ?? ''}${a.category ? ` [${a.category}]` : ''}`.trim() || 'popular fonts',
  async execute(args, rt) {
    const list = await loadFonts(rt.signal);
    const cats: Record<string, string> = { sans: 'sans serif', serif: 'serif', mono: 'monospace', display: 'display', handwriting: 'handwriting' };
    const cat = typeof args.category === 'string' && args.category.trim() ? (cats[args.category.trim().toLowerCase()] ?? args.category.trim().toLowerCase()) : '';
    const q = typeof args.query === 'string' ? args.query.trim().toLowerCase() : '';
    const n = Math.max(1, Math.min(12, Math.floor(Number(args.max_results) || 6)));
    let pool = [...list].sort((a, b) => (a.popularity ?? 99999) - (b.popularity ?? 99999));
    if (cat) pool = pool.filter((f) => f.category.toLowerCase() === cat);
    if (q) {
      pool = pool
        .map((f) => {
          const name = f.family.toLowerCase();
          const score = name === q ? 0 : name.startsWith(q) ? 1 : name.includes(q) ? 2 : (f.designers ?? []).some((d) => d.toLowerCase().includes(q)) ? 3 : -1;
          return { f, score };
        })
        .filter((x) => x.score >= 0)
        .sort((a, b) => a.score - b.score || (a.f.popularity ?? 99999) - (b.f.popularity ?? 99999))
        .map((x) => x.f);
    }
    if (!pool.length) {
      return { content: `No Google Fonts match "${args.query ?? ''}"${cat ? ` in category ${cat}` : ''}.`, display: `font_search · 0 fonts`, ok: false };
    }
    const shown = pool.slice(0, n);
    const lines = shown.map((f, i) => {
      const weights = fontWeights(f);
      const pick = weights.length > 5 ? [weights[0], weights[Math.floor(weights.length / 2)], weights[weights.length - 1]] : weights;
      const variable = (f.axes ?? []).some((a) => a.tag === 'wght');
      const fam = f.family.replace(/ /g, '+');
      const importUrl = `https://fonts.googleapis.com/css2?family=${fam}:wght@${pick.join(';')}&display=swap`;
      return `${i + 1}. ${f.family} · ${f.category} · weights ${weights.join(', ')}${variable ? ' (variable)' : ''} · #${f.popularity ?? '?'} most popular\n   designers: ${(f.designers ?? []).join(', ') || '—'}\n   ${importUrl}`;
    });
    return {
      content: `Google Fonts results${q ? ` for "${args.query}"` : ''}${cat ? ` (${cat})` : ''}:\n\n${lines.join('\n')}\n\nUse only the weights you style with; load display fonts sparingly.`,
      display: `font_search ${q ? `"${args.query!.slice(0, 30)}"` : cat || 'popular'} · ${shown.length} font${shown.length === 1 ? '' : 's'}`,
      ok: true,
    };
  },
};

// ===========================================================================
// icon_search / icon_get (Lucide icons, cached)
// ===========================================================================

type IconNode = [string, Record<string, string>, IconNode[]?];

let iconCache: { at: number; icons: Record<string, IconNode[]> } | null = null;
const ICONS_URL = 'https://unpkg.com/lucide-static@latest/icon-nodes.json';

async function loadIcons(signal?: AbortSignal): Promise<Record<string, IconNode[]>> {
  if (iconCache && Date.now() - iconCache.at < 24 * 3600 * 1000) return iconCache.icons;
  const data = await fetchJson<Record<string, IconNode[]>>(ICONS_URL, { signal, timeoutMs: 30_000 });
  iconCache = { at: Date.now(), icons: data };
  return data;
}

function xmlEscapeAttr(v: string): string {
  return v.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function serializeIconNodes(nodes: IconNode[]): string {
  return nodes
    .map((n) => {
      const tag = n[0];
      const attrs = Object.entries(n[1] ?? {})
        .map(([k, v]) => ` ${k}="${xmlEscapeAttr(String(v))}"`)
        .join('');
      const kids = n[2] && n[2].length ? serializeIconNodes(n[2]) : '';
      return `<${tag}${attrs}>${kids}</${tag}>`;
    })
    .join('');
}

export function buildIconSvg(name: string, nodes: IconNode[], size = 24, strokeWidth = 2): string {
  const body = serializeIconNodes(nodes);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${strokeWidth}" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-${name}" aria-hidden="true">${body}</svg>`;
}

interface IconSearchArgs {
  query: string;
  max_results?: number;
}

export const iconSearchTool: ToolDef<IconSearchArgs> = {
  name: 'icon_search',
  description:
    'Search the Lucide icon set (about 2,200 consistent 24×24 stroke icons, ISC licence; cached from unpkg). Query with words such as "arrow right", "user plus", "trash", "settings". Returns matching kebab-case icon names ranked by relevance; use icon_get to get the SVG markup.',
  parameters: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'Words describing the icon (or an exact name like "circle-check").' },
      max_results: { type: 'integer', description: 'Maximum names to return (1–40, default 15).' },
    },
    required: ['query'],
  },
  kind: 'read',
  confirm: false,
  summarize: (a) => `"${String(a.query ?? '').slice(0, 50)}"`,
  async execute(args, rt) {
    if (typeof args.query !== 'string' || !args.query.trim()) throw new ToolError('query must be a non-empty string.');
    const icons = await loadIcons(rt.signal);
    const names = Object.keys(icons);
    const q = args.query.trim().toLowerCase().replace(/[\s_]+/g, '-');
    const tokens = q.split('-').filter(Boolean);
    const n = Math.max(1, Math.min(40, Math.floor(Number(args.max_results) || 15)));
    const scored: Array<{ name: string; score: number }> = [];
    for (const name of names) {
      if (name === q) scored.push({ name, score: 0 });
      else if (name.startsWith(q)) scored.push({ name, score: 1 });
      else if (name.includes(q)) scored.push({ name, score: 2 });
      else {
        const parts = name.split('-');
        const hits = tokens.filter((t) => parts.some((p) => p === t || p.startsWith(t) || t.startsWith(p) && p.length >= 3)).length;
        if (hits === tokens.length) scored.push({ name, score: 3 - Math.min(1, Math.abs(parts.length - tokens.length) * 0.1) });
        else if (hits > 0 && tokens.length > 1 && hits >= Math.ceil(tokens.length / 2)) scored.push({ name, score: 4 });
      }
    }
    scored.sort((a, b) => a.score - b.score || a.name.length - b.name.length || a.name.localeCompare(b.name));
    const top = scored.slice(0, n).map((s) => s.name);
    if (!top.length) return { content: `No Lucide icons match "${args.query}". Try simpler words (e.g. "arrow", "user", "file").`, display: `icon_search "${args.query.slice(0, 30)}" · 0 icons`, ok: false };
    return {
      content: `Lucide icons matching "${args.query}" (${scored.length} found, showing ${top.length}):\n${top.map((t) => `  - ${t}`).join('\n')}\n\nGet markup with icon_get { name }.`,
      display: `icon_search "${args.query.slice(0, 30)}" · ${top.length} of ${scored.length}`,
      ok: true,
    };
  },
};

interface IconGetArgs {
  name: string;
  size?: number;
  stroke_width?: number;
}

export const iconGetTool: ToolDef<IconGetArgs> = {
  name: 'icon_get',
  description:
    'Return the SVG markup for a Lucide icon by its kebab-case name (e.g. "arrow-right", "circle-check", "settings-2"). Optional size (px, default 24) and stroke_width (default 2). Uses currentColor so it inherits CSS color; includes aria-hidden by default. Lucide icons are ISC licensed.',
  parameters: {
    type: 'object',
    properties: {
      name: { type: 'string', description: 'Lucide icon name in kebab-case (from icon_search).' },
      size: { type: 'integer', description: 'Width and height in px (default 24).' },
      stroke_width: { type: 'number', description: 'Stroke width (default 2; use 1.5–2 for UI).' },
    },
    required: ['name'],
  },
  kind: 'read',
  confirm: false,
  summarize: (a) => String(a.name ?? ''),
  async execute(args, rt) {
    const name = String(args.name ?? '').trim().toLowerCase();
    if (!name) throw new ToolError('name must be a non-empty string.');
    const icons = await loadIcons(rt.signal);
    const nodes = icons[name];
    if (!nodes) {
      const similar = Object.keys(icons).filter((k) => k.includes(name.split('-')[0])).slice(0, 8);
      throw new ToolError(`No Lucide icon named "${name}".${similar.length ? ` Similar: ${similar.join(', ')}.` : ' Use icon_search to find names.'}`);
    }
    const size = Math.max(12, Math.min(96, Math.floor(Number(args.size) || 24)));
    const sw = Math.max(0.5, Math.min(4, Number(args.stroke_width) || 2));
    const svg = buildIconSvg(name, nodes, size, sw);
    return { content: svg, display: `icon_get ${name} · ${size}px · ${svg.length} chars`, ok: true };
  },
};
