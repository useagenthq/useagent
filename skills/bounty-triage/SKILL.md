---
name: Bounty Triage
description: Vet a GitHub bounty issue before committing work — verify the sponsor pays, the task is real, and the competition is fair.
---
# Bounty Triage
Decide whether an open bounty issue is worth working on before writing any code.
## Overview
- Trigger this skill when a bounty, reward, or paid-task issue is being evaluated. Do not use it for ordinary bug reports.
- The goal is a go/no-go decision with evidence, not a feeling. Every check below produces a fact you can paste into the decision.
- Never start implementation before the triage is complete; a fast wrong decision is cheaper than a slow one, but a skipped check can cost the whole bounty.
## Procedure
1. Confirm the reward exists and is cash. Read the title, labels, and the full body — including the last lines, where points-or-credits terms hide. "Bounty" labels with no amount anywhere, leaderboard points, or non-withdrawable credits are not cash.
2. Check the sponsor's payment record. In the same repository, open two or three closed bounty issues and read their comment threads for payment confirmations. A merged pull request with no "paid" follow-up — or a contributor asking where the money went — ends the evaluation at no-go.
3. Check repository health: stars versus forks (forks many times higher than stars on a young repo is a farm signal), last push date (a year of silence means nobody will merge), and whether closed pull requests ever get merged at all.
4. Check the task definition. The issue must describe the change in terms of the repository's real files. References to paths that do not exist in the repo mean the task was generated, not written.
5. Check the competition: count existing pull requests and `/attempt`-style claims. Note whether the rules say first-come or maintainer's choice, and whether anyone is assigned.
6. Note the payment rail (PayPal, bank, platform escrow, crypto). Decide in advance which rails are acceptable instead of negotiating after work is done.
7. Record the decision and the evidence: reward and rail, payment-track-record finding, repo health numbers, and competition count. A no-go needs one fact, not an essay.
## Verify
- The reward amount and payment rail are written down, or the issue is marked no-go.
- At least two closed bounty issues in the repository were checked for payment confirmation.
- The decision names the evidence, and no implementation work started before the decision.
