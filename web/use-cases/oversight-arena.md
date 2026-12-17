# OversightArena: an ML research paper, end to end

How one tavya project holds an empirical AI-safety study from library to paper: OversightArena, a Python library for measuring what scalable-oversight protocols reward, the experiments run with it across more than twenty models, and a 19-page paper with 19 figures, with 213 of its 223 commits made by agents.

By Abhimanyu, tavya's founder, with tavya agents. The code is [open source](https://github.com/abhimanyupallavisudhir/so-arena).

## The question

Debate and its relatives are meant to be *trained against*: a weak judge rewards whichever agent argues better, and if lies are harder to defend, training makes agents honest. Most experiments instead report how accurate the judge is. The paper, *Does Training Against Debate Reward Honesty? Empirical Incentive Compatibility of Oversight Protocols on Conceptual Reasoning* (November 2026), measures the incentive itself: the covariance between what a protocol rewards and whether the behaviour it rewards is honest.

## What was run

| | The study |
|---|---|
| Protocols | 5: consultancy, sequential and simultaneous debate, recursive debate, prover-estimator debate |
| Questions | 927 conceptual-reasoning questions from 31 families, chosen from 3,437 so that the agents know the answer and the judges do not |
| Samplers | 4, of increasing optimization pressure: instructed arguments, the same keeping only real lies, best-of-n against the judge, and prompt optimization by a frontier model |
| Equilibria | PSRO self-play, both debaters best-responding to each other, on 390 held-out questions |
| Panel | 20 agent models and 9 judges on 300 unselected questions |
| Result | 19 pages, 19 figures |

One finding: under optimization, simultaneous debate stays incentive compatible and sequential debate does not, and most of debate's apparent gain with stronger judges is the judge's own prior.

## One workspace, from library to LaTeX

The tavya project holds the whole study:

- **The library and its experiments** in one repository: OversightArena itself (protocols, reward rules, samplers, metrics, built on [Inspect](https://inspect.aisi.org.uk)), 44 experiment scripts, their results as CSV files and figures, and the paper's LaTeX and compiled PDF in `docs/paper`.
- **Agents doing the work.** From 24 September to 9 December 2026, 213 of the repository's 223 commits were co-authored by Claude Opus 5.5 working in tavya tasks: every commit to the paper's LaTeX and its figures, and all but one to the experiments and their results.
- **Its other papers beside it.** The same project holds the PhD thesis and other papers as their own repositories, so an agent working on one can read the others.

## Why a workspace, not a chat

A study like this is weeks of work across code, runs, numbers and prose. In tavya each step is a task with its own computer, the results stay in the repository where the next task finds them, and the paper is rebuilt from them. Nothing has to be pasted back into a chat window.

## Next

- [Run many agents in parallel](/docs/parallel-agents)
- [Files Git ignores](/docs/ignored-files)
- [The launch film, made by agents](/use-cases/launch-film)
