# Triage Labels

The skills speak in terms of five canonical triage roles. This file maps those roles to the actual label strings used in this repo's issue tracker (GitHub issues in `aimu1787/guess-the-song`).

| Label in mattpocock/skills | Label in our tracker | Meaning                                  |
| -------------------------- | -------------------- | ---------------------------------------- |
| `needs-triage`             | `needs-triage`       | Maintainer needs to evaluate this issue  |
| `needs-info`               | `needs-info`         | Waiting on reporter for more information |
| `ready-for-agent`          | `ready-for-agent`    | Fully specified, ready for an AFK agent  |
| `ready-for-human`          | `ready-for-human`    | Requires human implementation            |
| `wontfix`                  | `wontfix`            | Will not be actioned                     |

When a skill mentions a role (e.g. "apply the AFK-ready triage label"), use the corresponding label string from this table.

Every issue carries exactly one of these five labels, plus exactly one **category** label and
optionally one **priority** label.

## Category (exactly one)

| Label | Meaning |
| ----- | ------- |
| `bug` | Something is broken |
| `enhancement` | New behaviour, or a change to existing behaviour |

## Priority (at most one)

| Label | Meaning |
| ----- | ------- |
| `P0` | 最高优先级 — blocks everything else |
| `P1` | 中等优先级 |
| `P2` | 低优先级 |

## Other labels

`docs`, `test`, `refactor` and any ad-hoc label are free-form.
