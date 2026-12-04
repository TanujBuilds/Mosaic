# Draft: launch posts

*Drafts for R42. Nothing here has been posted. The owner edits and posts them.*

## Show HN

**Title:** Show HN: Mosaic – let cheaper models do coding work, get one reviewed Git commit

**Body:**

I'm a solo dev and I kept running out of Claude and Codex usage in the middle of real work. A lot of that work didn't need a frontier model, but I couldn't trust a cheaper model's output without checking everything by hand.

Mosaic is a local coordinator for Mac. Your coding app (Claude Code or Codex) stays the manager. A cheaper model, local or hosted (anything OpenAI-compatible), does the work in its own copy of the repo. Before anything lands:

- the worker only edits the files the plan allows,
- checks run that the worker can't edit,
- an independent review looks at the checked change,
- you approve the landing, and you get exactly one commit, even across crashes and restarts.

What it is not: a proven way to save money. Small benchmarks against plain Codex didn't show a saving, and review costs model calls too. **[R22]** I ran a bigger benchmark on multi-file jobs: <result, sample size, link to docs/BENCHMARK.md>.

It's MIT-licensed. Install is one line, and the installer is readable first. I'd love to hear what breaks.

## X thread

1. I kept hitting my Claude/Codex limits halfway through real work. So I built Mosaic: your coding app stays the manager, cheaper models do the pieces, and you get one reviewed Git commit. Free + open source, Mac. 🧵
2. The worker gets its own copy of your repo. It can't touch your checkout, and it can't edit the checks that judge it.
3. Checks pass → independent review → Mosaic asks before landing → one commit. It survives restarts and crashes.
4. Honest part: it hasn't been shown to save money yet. **[R22]** <one line from docs/BENCHMARK.md>
5. Repo + one-line install: <link>. Tell me what breaks.

## Reddit (r/LocalLLaMA)

**Title:** I built a way to use a local model as a coding worker without trusting its output blindly

**Body:** I run DeepSeek locally and wanted it to do real coding work inside Claude Code and Codex. The hard part wasn't calling the model. It was trusting what it wrote. Mosaic gives the local model its own copy of the repo, checks it can't edit, and an independent review, and only then gives you one Git commit. Any OpenAI-compatible endpoint works. It's free and MIT-licensed, for Mac for now. **[R22]** <benchmark line>. Feedback welcome, especially from people running other local models.

---

Notes for the owner:

- Add a line about yourself (age, background) only if you want it public. The repository is public, so it's left out here.
- Only post after the R22 numbers are in, and quote them exactly.
- Replace `<link>` with the repository URL when posting.
