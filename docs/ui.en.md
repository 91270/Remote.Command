[中文](ui.md) · [English](ui.en.md)

# UI development and acceptance checks

New users pair a device and then connect ChatGPT. Returning users can check availability, change approval settings or copy the MCP URL directly from My devices. Only administrators see the management navigation. Each API must still enforce access independently.

## Pages and components

Static markup lives in `web/` and dynamic console content lives in `web/dashboard/`. When changing a control, check the template, generated elements and narrow layout together.

| Surface | Files | Interaction and hierarchy |
| --- | --- | --- |
| Home | `landing.html`, `landing.css`, `landing.js` | Show a concrete task, then explain setup, access and quotas |
| Sign-in, activation and OAuth consent | `index.html`, `src/google-auth.ts`, `src/oauth.ts`, `src/web-i18n.ts` | Identify the account and AI client before asking for consent |
| Navigation and refresh | `index.html`, `dashboard.js`, `dashboard.css` | Use a sidebar on wide screens and a drawer on narrow screens. Keep existing content and offer retry when refresh fails |
| My devices | `devices.js` | Separate adding a device, entering a pairing code and connecting an AI client. Preserve expanded instructions and device settings during refresh |
| Activity and device monitoring | `tasks.js`, `admin.js`, `core.js` | Show pending approvals first. Both logs share a row renderer. Translate enum values by field and preserve literal names |
| Call details and console approval | `index.html`, `tasks.js` | Separate results from sync status. Reveal the record ID and argument digest on demand |
| Usage and plans | `usage.js` | Separate monthly limits from recent trends. Hide the quota bar for unlimited plans and leave the success rate unset when no calls have finished |
| Account settings | `index.html`, `dashboard.js`, `web/i18n.js` | Group appearance, language (`简体中文` / `English` / `Follow system`) and account actions together |
| Administration | `admin.js`, `dashboard.js` | Separate overview, users, invitations and redemptions, monitoring and settings. Show only fields that apply to the selected plan |
| Standalone approval | `approve.html`, `approve.css`, `approve.js` | Check the device, operation, expiry and arguments. Disable decisions and offer a status check when the outcome is unknown |
| Embedded AI client views | `approval-card.html`, `call-review.html`, `src/call-review.ts` | Offer actions supported by the client and auto-adapt language from host `locale` or browser settings. Both views share theme variables |

## Component inventory and rationale

These rules apply in both themes. Use text or control state to convey actions, selection and errors independently of color. Reflow narrow layouts while keeping the keyboard sequence consistent with the visual order.

| Component and location | Previous difference or risk | Convention and check |
| --- | --- | --- |
| Titles, brand, icons and themes across pages | Scattered brand and color definitions | Share the type scale and theme variables. Pair navigation icons with text, name icon buttons and hide decoration from screen readers |
| Buttons and links on home, console and embedded views | Inconsistent primary actions | Use solid primary buttons, outlined secondary buttons and text for inline actions. Identify destructive actions and use links for navigation. Check hover, pressed, focus and disabled states |
| Inputs, search and selects in sign-in, activation, filters and administration | Labels, hints and errors mixed together | Provide names and explain blank values. Only validate fields for the selected plan. Wrap filters on small screens |
| Radio buttons, checkboxes and pairing code in pairing and approval | Input could be confused with verified data | Make labels clickable. Label each position, support full-code paste and recheck after edits. Remember rules only on explicit selection |
| Headers, sidebar, tabs and segmented controls in the console | Desktop actions crowded narrow headers | Use a drawer at 860 px and below. Disable background interactions while open. Escape restores focus. Support arrow keys on tabs and indicate the selected theme |
| Sections, cards and disclosures in device settings and guides | Nested borders and refresh resetting expanded sections | Separate peer sections with headings and dividers. Preserve the chosen state of guides and advanced settings on refresh |
| Lists, tables, filters, and row actions in devices, activity and logs | Inconsistent empty search feedback | Keep status text and actions visible. Align filters on one row on desktop and wrap or stack secondary fields on narrow screens. Offer a filter reset for no matches |
| States, metrics, progress and charts in devices, usage and plans | Misleading unlimited quota bars and pointer-only details | Show percentages only for finite limits. Adjust tick density to available width, support taps, arrow keys and Escape, and keep tooltips clear of the header |
| Dialogs and steps in connection, rename, plans and approval | Duplicate close actions and long arguments crowded controls | Associate titles with dialogs and separate cancellation from submission. Respect bottom safe areas and scroll approval arguments independently on phones |
| Validation, notices and retry in forms and refresh | A failed refresh could resemble sign-out | Announce loading and success, explain warning impact and offer recovery near errors. Return to sign-in only on confirmed session loss |
| Approval menu in device rows | New modes could obscure legacy pairing limits | Explain each choice, support arrow keys and Escape, and show legacy restrictions as read-only advanced settings |
| Connection diagram, templates, commands and copy actions on home and devices | Operational jargon on sign-in and repeated copy actions | Replace the diagram with connection steps. Copy instructions individually and provide one URL copy action. Wrap commands or scroll within their block |
| Call results in details and embedded views | Approval could be mistaken for success | Distinguish approval, execution and result availability. Preserve original output and recheck the same task on uncertainty |

Before editing, locate the component above and check its static template and dynamic renderer. Add new component types, states and test cases to both language versions and review related screens in both themes.

## Reusing styles and behavior

1. Define semantic variables and layered shadows in `web/tokens.css`. Use `--text` and `--text-secondary` for copy, `--accent` for links, `--action` for primary backgrounds, and `--*-border` for semantic borders. Define both themes with `light-dark()` and check system and manual theme selection.
2. Maintain buttons, forms, notices and focus styles in `web/components.css` (using self-hosted `web/chevron-down.svg` for select arrows to comply with CSP). Use spacing steps of 4, 8, 12, 16 and 24 px and radii of 6, 8 and 12 px. Body copy starts at 14 px. The base control height is 36 px, increasing to 44 px on touch screens.
3. Keep canvas-to-surface layout and specialized components in page stylesheets (distinct top-level sections with flat row dividers inside). Register new assets in `src/dashboard.ts`. The server injects theme variables into embedded views so they can load independently.
4. Prefer native buttons, forms, disclosures and dialogs. Reuse `button`, `act`, `notice`, `confirmAction` and `emptyState` from `core.js`. Emphasize one primary action per step and provide accessible names for icon buttons.

## States and access

- Distinguish initial loading, empty data, unmatched filters and read errors. Offer a filter reset when nothing matches. Keep input after save failures and block duplicate submissions.
- Bilingual support is powered by `web/i18n.js` (loading standalone locale packs `web/locales/zh-CN.js` and `web/locales/en.js` for client templates, console modules, and structured `api.err.*` error codes) and `src/web-i18n.ts` (loading `src/locales/web-zh-CN.ts` and `src/locales/web-en.ts` for server-rendered auth/consent HTML and API errors), persisted in `localStorage` and the `rcm_lang` cookie (`?lang=` query > `rcm_lang` cookie > `Accept-Language` / browser locale, where `zh*` selects `zh-CN` and everything else falls back to `en`). Keep 100% key and `{placeholder}` parity across both locale packs.
- Use consistent terminology for devices, AI clients, approval modes, online, offline, disabled and unlimited usage. Use four Chinese characters for top-level Chinese navigation. Keep user input, system enums and operational details distinct.
- Full access skips console approval. Smart approval assesses risk in the workspace and trusted directories. Other directories require approval each time and cannot use remembered rules. Ask requires confirmation for every operation. Local protections and existing pairing restrictions remain in effect.
- Pairing only asks for an approval mode. Keep trusted directories, command restrictions, legacy pairing limits and client diagnostics read-only under advanced settings. After expiry, resume or a submission conflict, check the original task before allowing another decision.

## Acceptance checks

Build and run the UI regression tests, then run the full suite. Browser tests need Chrome or Chromium. Set `RCM_TEST_CHROME_PATH` to specify a binary. Check the output for skipped browser tests.

```sh
npm run build
node --test test/web-i18n.test.mjs test/dashboard-browser.test.mjs test/dashboard.test.mjs test/approval-card.test.mjs test/call-review.test.mjs test/usage-ui.test.mjs
npm test
```

- Use an isolated account to check light, dark and system themes as well as both Simplified Chinese and English views. Capture key pages at widths of 320, 375, 390, 430, 768, 1024, 1280, 1440 and 1920 px. Inspect full pages and viewport captures for sticky bars, form focus, bottom actions and safe areas.
- Use the keyboard to open and close navigation and check focus restoration. Use arrow keys to switch tabs and chart points. Tap for details. Enter a long device name and check that states and actions remain visible when tables become lists.
- Simulate slow responses, offline periods, failed saves, expired approvals and decisions on other clients. Check recovery, duplicate submission prevention and draft persistence during refresh. Use test fixtures for shared screenshots and exclude real accounts, pairing codes and tokens.
- Chrome viewport emulation helps reproduce layout issues. Also verify changes involving native keyboards, display cutouts or embedded browsers on target devices.
