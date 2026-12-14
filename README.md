# Handover Agent

**Don't let knowledge leave with people.**

Handover Agent is a Rovo agent for Jira and Confluence, built on Atlassian Forge for Codegeist 2026. When a teammate is leaving, it finds what they know but never wrote down, interviews them before they go, and gives each successor a briefing built from real Jira and Confluence evidence.

![Architecture](docs/architecture.png)

## Why

Existing handover apps transfer **ownership**: they reassign issues, filters and dashboards. Nobody transfers the **knowledge**: what is half-done, why, and what only exists in someone's head.

## What it does

| Who | Says to Rovo | What happens |
|---|---|---|
| Manager | "Ada Isadora is leaving on 2026-12-20. What is she working on?" | Rule-based analysis of Jira and Confluence. Every gap has evidence. Results are grouped by risk category, then by work area. |
| Manager | "Create the handover pages." | One overview page plus one page per work area, with numbered questions, in a Confluence space called **Handovers**. |
| Person leaving | "I am Ada Isadora. Let's do my handover interview." | Questions are asked one by one. Each answer is written back into the page. |
| Successor | "I'm taking over Mobile Dev from Ada Isadora. What do I need to know?" | What was handed over (in the leaver's own words) and what is still unknown. |

## The rules (deterministic code, no AI)

| Rule | What the code checks | Source |
|---|---|---|
| R1 Silent work in progress | In progress with no comments, or no comment for 14+ days | Jira |
| R2 Missing context | No description, or a title shorter than 10 characters | Jira |
| R3 Single-author document | Every version of the page was written by the leaver | Confluence |
| R4 Isolated work | No links, subtasks or parent | Jira |
| R5 Outdated document | Not updated for more than 365 days | Confluence |
| Knowledge concentration | The leaver resolved at least 50% (and at least 5) of a project's resolved work items | Jira |

**Design principle: code finds the evidence, AI does the talking.** Gap detection, risk scores, grouping and question numbering all happen in `src/index.js`. The agent explains the results and runs the conversation. Its prompt forbids inventing items and rewriting answers.

## Rovo actions

| Action | Verb | Purpose |
|---|---|---|
| `analyze-handover` | GET | Find the person, run all rules, group the questions |
| `create-handover-pages` | CREATE | Re-run the analysis and write the Confluence pages |
| `get-handover-questions` | GET | Read the unanswered questions from the latest handover pages |
| `record-handover-answer` | UPDATE | Write one answer into the right page |
| `get-successor-briefing` | GET | Answered vs. still unknown questions for one work area |

Rovo asks the user to confirm before any CREATE or UPDATE action.

## Try it

1. Install the app on **both Jira and Confluence** of a site with Rovo enabled.
2. In Confluence, create a space named **Handovers** (default access). Without it, the agent asks which space to use.
3. Open Rovo chat, choose **Handover Agent**, and use the prompts in the table above.

## Privacy

- Runs on Atlassian: no external servers, and no data leaves the site.
- No Forge storage. The only output is Confluence pages in your own site.
- Logs with names or page titles are only written when the `DEBUG_LOGS` variable is `true` (development only).
- Privacy policy: https://gist.github.com/AbbyLeong04/2c17df92f0c0518ae3cd87e631010927

## Development

```bash
npm install
forge deploy                     # development environment
forge install --upgrade          # after changing scopes
forge logs --since 15m

# detailed logs in development only
forge variables set -e development DEBUG_LOGS true
```

## Known limitations and next steps

- The app does not yet verify that the person answering the interview is the person leaving.
- Decision log: extract "what was decided and why" from comments.
- Bring in knowledge from other tools (GitHub, Google Drive) through Rovo connectors.
- A team-wide knowledge risk map, before anyone leaves.

Built by Abby Leong ([@AbbyLeong04](https://github.com/AbbyLeong04)).
