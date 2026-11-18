# Mock Project Plan: target application for the QA agent team

> **Status: DRAFT - being filled in as we plan.**
> This document describes a mock target project that the QA agent team (QA Lead, Watcher, Analyst, Automation engineer, Runner) will work against. Its purpose: give the agents a realistic, fully controlled application so we can measure how they perform under various conditions (seeded bugs, noisy tickets, chat chatter, flaky backends, etc.).
>
> Anything marked **TBD** is waiting on decisions during planning. Nothing here is implemented yet.

## 1. Purpose and goals

- Build a **mock project** (a fake product with real, runnable code) that the five agents operate on end-to-end.
- The target has three surfaces: **a website, an iOS app, and an Android app**.
- Use it as a test bench: observe and measure agent performance (quality of cases, flows, failure classification, reports, cost, safety) under **various conditions** - seeded defects, tracker/chat noise, backend failure modes, ambiguous or conflicting requirements.
- Everything stays fake and self-contained: no company data, no real credentials, no external dependency required to run.

## 2. Overall shape

- One product, three client surfaces (web, iOS, Android), backed by one backend.
- Surrounding the app, four supporting "tools", all mocked and all owner-editable:
  - a **Jira-like project management tool** (tracker)
  - a **Figma-like design document tool** (designs)
  - a **Slack-like human communication tool** (chat)
  - **3rd party integrations**: payment provider, 3rd party seller stores, shipment company
- The existing demo assets (fixtures, scripts, runner, agents, safety model) are the starting point; the new mock project is the target they point at.

## 3. Backend (BE)

Domain: **e-commerce** - the app sells various products organized by category.

The BE manages:

- Inventory
- Product specs
- Pricing
- Campaigns
- Customers

Decisions:

- **Storage: SQLite** (real lightweight DB). Data states are realistic, agent-generated data survives restarts, and weird conditions can be seeded directly (stock changes mid-run, price updates, campaign edge cases).
- Tech stack: **TBD.**
- API surface and its spec format (REST/GraphQL, OpenAPI/Markdown) - the Analyst needs a citable source. **TBD.**
- Failure-mode switches for condition testing (extends the pattern of the current `mock-backend`): **TBD**, collected in section 11.

## 4. Web

Decisions:

- **A separate web app** (not the RN codebase's web output) - realistic for e-commerce, and it keeps the mobile flows close to the existing demo setup.

Expected decisions:

- Framework / stack: **TBD.**
- How testIDs/selectors are exposed (parity with mobile)
- Environment entry point for the Runner (local server URL)

## 5. Mobile apps (iOS and Android)

Decisions:

- **One cross-platform codebase: Expo / React Native** (as in the current demo), producing both the iOS and the Android app.

Expected decisions:

- testID conventions on both platforms
- Simulator/emulator strategy for runs

## 6. Project management tool (tracker, Jira-like)

Core features:

- **Project board** with sprints and a **backlog** for pending tasks.
- **Ticket entity**: description, comments, ticket type, status.
- Statuses: `to-do`, `in progress`, `ready for test`, `QA failed`, `ready to release`, `done`.
- **Owner-editable data file in YAML** so ticket values - status, description, comments - can be changed by hand at any time. No UI required in the first version; the file *is* the tool.

Notes for the agent flow:

- `ready for test` is the trigger state the Watcher/Lead care about (a ticket entering it should lead to a case and a script).
- `QA failed` is where the Lead's verified findings land - via the owner, never written by an agent.
- Agent writes to the tracker file are an **outward action**: the Lead drafts tickets/comments in the repo; the owner applies them to the tracker file. Hook should protect the tracker file as owner-only.

Open decisions:

- Ticket types (story / bug / task / chore?) and fields (priority, labels, assignee, acceptance criteria). **TBD.**
- Sprint semantics for the agents (does a sprint boundary change what gets tested?). **TBD.**

## 7. Design document tool (Figma-like)

- A place to **store design documents** for the app; the owner can **add new designs and edit existing ones** (examples to be provided later).
- Designs are a source for the Analyst (design notes rank in the current source hierarchy: PRD > API spec > design notes > ticket criteria) and the Automation engineer (screens and elements the flows must match).
- Owner-editable, like the tracker: a folder of documents in the repo, no agent edits them.

Open decisions:

- Document format for a "design" (structured text per screen, image with annotations, or both). **TBD** - waiting on the examples.
- Whether the agents read designs as text or need to view images. **TBD.**

## 8. Human communication tool (chat, Slack-like)

- Keeps **human conversations about the project**; **analyzed daily** by the Watcher.
- **Owner-editable** data file, same pattern as the tracker.
- Follows the existing safety model: the fetch step redacts secrets and flags instruction-like text; the Watcher is read-only; everything quoted is data, never acted on.

Open decisions:

- Structure (channels, DMs, threads?) **TBD.**
- What is planted here for condition testing (injections, noise, test-relevant chatter). **TBD** - collected in section 11.

## 9. 3rd party integrations

Three mocked integrations:

1. **Payment provider** - checkout, authorization, refunds; failure modes (declines, timeouts, duplicate webhooks).
2. **3rd party seller stores** - external sellers' inventory/product data feeding the catalog.
3. **Shipment company** - shipping calculation, tracking updates, failure modes (lost packages, delayed scans).

Decisions:

- **Each integration is a separate mock HTTP service** with its own failure-mode switches - realistic network boundaries, so timeouts, outages and flaky behavior can be simulated independently of the BE.

Open decisions:

- Which failure modes each integration exposes. **TBD** - collected in section 11.

## 10. Test environments

**TBD** - where suites run (local browser, iOS simulator, Android emulator), environments (dev/staging), host resource monitoring, run lock strategy across multiple devices/platforms.

## 11. Conditions to test agent performance

The "various conditions" matrix. **TBD** - candidates so far:

- Seeded bugs per surface
- Backend failure modes (inventory, pricing, campaigns)
- Integration failure modes (payment declines/timeouts, seller feed errors, shipment delays)
- Noisy or ambiguous tickets; conflicting requirements between PRD, API spec and designs
- Prompt injections in tickets and chat
- Missing testIDs on purpose
- Sprint boundary effects on the board

## 12. Relationship to the existing demo repo

Decisions:

- **Same repo, as a monorepo.** The agents' machinery (runner, hooks, agent definitions, scripts) stays; the new target app is added as packages (e.g. `be/`, `web/`, `mobile/`, `integrations/`), replacing the single `app/` + `mock-backend/` target over time.

Open decisions:

- Which existing pieces (runner, hooks, agent definitions, fetch/redact) are reused as-is, adapted, or replaced: **TBD.**

## 13. Open questions

1. BE tech stack (language/framework) and API spec format.
2. Web framework (Next.js or similar) and its selector/testID strategy.
3. Ticket types and fields in the tracker; sprint semantics for the agents.
4. Design document format (waiting on examples from the owner).
5. Chat structure and how daily analysis is triggered/scheduled.
6. Which failure modes each integration and the BE expose.
7. Test environments: where each platform's suites run; run lock strategy across multiple devices.
8. How failure modes and conditions get switched (config file, CLI flags, backend endpoints).
