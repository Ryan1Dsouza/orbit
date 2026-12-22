# Relay build stages • ORBIT ’26

**Deadline: 22 December 2026, 3 PM IST.** Aim for a working demo on December 21. Freeze the submission candidate at 1 PM on December 22 and reserve the submission window for uploads and link checks.

## Demo contract

Start a shipping-policy review, save progress, simulate a worker outage and switch to an approved second route. Require a test to catch an incorrect free-shipping claim before showing success. Use disposable data and label simulated failures and recorded responses visibly.

| Stage | Deliverable | Exit test |
|---|---|---|
| 0. Foundation | Windows toolchain, pnpm workspace, React shell, Rust host, TypeScript runner | Frozen install, frontend and runner builds, offline tests and native debug build succeed. Confirm desktop version in the window. |
| 1. Connect | Start the Node worker from Rust over stdio. Add a read-only agent list and diagnostic events. | Detect installed and missing executables separately. A version check alone cannot mark an agent authenticated. Closing Relay stops its worker. |
| 2. Run one real review | Give OpenCode a small approved fixture. Stream messages and record model, outcome and time. | The reviewer requests the missing discount rule. Relay supplies the approved rule and displays the returned fix. Cancel and timeout both terminate cleanly. |
| 3. Preserve state | Persist LangGraph checkpoints, task IDs, revision, permissions and a redacted action log in SQLite. | Restart Relay after review. Recover pending tests without repeating the review. A changed input invalidates stale evidence. |
| 4. Replace a failed agent | Connect an independent second route, such as local Ollama or an eligible Gemini endpoint. Preview context before sharing. | Switch after a simulated quota failure. Never rerun an unresolved write. With no eligible backup, pause without spending or leaking context. |
| 5. Verify | Run trusted tests outside the agent. Show exit code, evidence and a bounded correction loop. | A false success claim fails. The corrected patch passes all fixtures. A request to deploy stays blocked. |
| 6. Visual workflow | Render review, handoff, test and approval nodes in React Flow. Let users change priority and inspect each event. | The graph matches the actual run. A user can pause, switch and resume without the terminal. |
| 7. Prompt to workflow | Add Gemini Flash via Vercel AI SDK, with Groq as eligible fallback. Validate generated graphs with Zod before preview. | One prompt drafts the demo workflow. Unknown tools and unbounded loops are rejected. The manual template still works without API keys. |
| 8. Rehearse and ship | Fresh-clone test, Windows package if time allows, mentoring log, PPT and recorded walkthrough. | Another teammate can run the demo from the README. Final branch is merged into the team fork, credentials excluded and judge links readable. |

## Schedule and cut line

- **December 21 morning:** Stages 0–2. Identify and test the second route early. Split UI and fixture work after agreeing on event fields.
- **December 21 afternoon:** Stages 3–5. Prioritize proof of restart, replacement and independent tests over adding providers.
- **December 21 evening:** Stage 6 and the first complete rehearsal. Record a backup walkthrough. Attempt stage 7 only after the manual workflow passes.
- **December 22:** Arrive by 9 AM. Capture mentoring feedback from 10:30 AM, implement a measurable change and record before/after evidence in [MENTORING.md](MENTORING.md). Finish stage 8. Submit team details, fork link, accessible Google Drive video and PPT between 2:15 PM and 3 PM IST.

If the second route is unavailable, demonstrate an explicitly assisted handoff. Do not count a second model behind the same failed application as independent application recovery.

## Acceptance fixtures

Use integer cents. Free shipping applies when total minus discount is at least 5000. Check (5000, 0) true, (4999, 0) false, (6000, 1500) false, (5000, 5000) false and (9999, 4999) true. Save evidence against the tested revision.

## Deferred

Full IDE extensions, cloud sync, plugin distribution, signed automatic updates, advanced code graphs and large GPU benchmarks follow the demo. Claude Desktop MCP remains an experiment until a real tool call works. Never require an external account for the offline setup test.
