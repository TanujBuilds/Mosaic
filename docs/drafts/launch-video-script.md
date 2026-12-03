# Draft: two-minute launch video

*Draft for R42. Not recorded or published. One take, screen recording plus voice-over. Hide personal paths, keys and the worker's address before recording. Use a throwaway demo repo.*

| Time | On screen | Voice-over |
| --- | --- | --- |
| 0:00 | A coding app showing a usage-limit warning | "If you code with Claude Code or Codex, you've probably hit this wall halfway through something real." |
| 0:10 | Terminal: the one-line install, then `mosaic config` | "Mosaic is a free, open source tool for Mac. One line installs it. Here's my setup: Claude Code as the manager, and a cheaper model as the worker." |
| 0:25 | Project chat: "Use Mosaic to fix the failing test." | "I just ask in my project chat. Same place I always work." |
| 0:35 | The draft plan: scope, protected checks, limits | "Mosaic shows me the plan first: which files the worker may change, which checks it has to pass, and the limits. I approve it once." |
| 0:50 | `mosaic observe` with the Team section | "The worker gets its own copy of the repo, so it never touches my checkout. I can watch who's doing what." |
| 1:05 | Checks failing, then passing; a review result | "The worker can't edit the checks that judge it. When they pass, an independent reviewer looks at the change." |
| 1:20 | The landing pop-up: Land / Another review / Not now | "Nothing lands without asking me. I can also ask for one more review." |
| 1:30 | `git show` of the single commit | "And I get one clean commit." |
| 1:40 | `mosaic scorecard` | "The scorecard shows how each job went: time, first-try checks and review, fix rounds, worker tokens." |
| 1:50 | README "honest note" section | "Honest part: it hasn't been shown to save money yet. **[R22]** It's about safe delivery first. Try it, tell me what breaks." |

Before recording, check that every step works on the release you show. The Team section and the "Another review" button need a release that includes them.
