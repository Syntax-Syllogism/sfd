---
title: Org assignment
description: "Assign permission sets and permission set licenses to users with sfd org assign, including per-user results, exit 68 for partial success and the lookups each command makes."
---

`sfd org assign` gives users permission sets and permission set licenses in the target org. It is the sfd form of `sf org assign permset` and `sf org assign permsetlicense`, and `--sf-json` prints the same envelope.

```bash
sfd org assign permset -n Sales_Reporter -n Sales_Admin -b ana@example.com -o my-org
sfd org assign permsetlicense -n Sales_Cloud_User -o my-org
```

Both commands need at least one `-n <name>`. Without `-b`, they assign to the target org's user. Run `sfd help "org assign permset"` for the option list.

## What each command does

Both commands take `-n`/`--name` and `-b`/`--on-behalf-of`, and both can repeat either option. Every name is tried for every user. The result is one entry per (user, name) pair.

### `org assign permset`

1. Each `-b` value is resolved through the local username and alias store, then looked up as a `User` by `Username`. All users are resolved before any assignment. An unknown user fails the whole command with `No record found`, and nothing is assigned.
2. Each permission set name is checked locally. A name that contains a single quote or a backslash is a failure for every user, with the message `Invalid permission set name`. It is not sent to the org. Permission set API names hold only word characters, so this costs nothing.
3. Each pair is assigned with the library's `User.assignPermissionSets`. A failure is recorded for that pair and the loop goes on. A session error (an expired token, for example) is rethrown, so the daemon's normal session handling applies. See [Auth and cache invalidation](auth-cache.md).

A permission set that the user already has is a failure for that pair, with the org's message. sfd does not treat it as a success.

### `org assign permsetlicense`

1. Each name is looked up as a `PermissionSetLicense` by `DeveloperName` or `MasterLabel`. If the license is not found, every user gets a failure with `PermissionSetLicense not found`. If the lookup fails for another reason, such as a request limit or several matching licenses, the failure carries that message.
2. Each user is looked up by `Username`, then a `PermissionSetLicenseAssign` record is created.
3. A license the user already holds is a success, with a warning on stderr (`The user "<name>" already has the Permission Set License "<license>"`). This is the same end state, and sf treats it the same way.

Unlike `permset`, an unknown `-b` user does not stop the command. It becomes a failure for each license, and the other users are still assigned. The two commands differ here, and the difference is recorded under [Known gaps](#known-gaps).

## Output and exit status

Text output has one line per pair: `assigned <name> to <user>` for a success and `failed for <user>: <message>` for a failure. The failure line does not name the permission set or license, so when you pass several names, read the failures with `--sf-json`, which has the name on each entry. For permission sets, the failure also carries the org's `errorCode` and `fields` when the org returns them. When several errors come back for one pair, the message says so and points to `--sf-json` for the details.

The exit status depends on how many pairs succeeded:

| Result | Exit |
| --- | --- |
| Every pair succeeded, or there were no pairs to try | 0 |
| Some pairs succeeded and some failed | 68 |
| Every pair failed | 1 |

The status is computed by `assignmentStatus` in `src/format.mjs`. Exit 68 means partial success: the successes happened and are not rolled back, so a re-run only needs the failed pairs.

With `--sf-json`, the result is `{ successes, failures }`, where each entry has the user's name and the permission set or license name. Permission set licenses also include `warnings`. The envelope status uses the same 0, 68 and 1 rules.

## Policy

Both commands are org writes. They require approval under the safety policy: the `--confirm` line in their help, and exit 4 when the target org is production or unknown. They are not queued with the project, because they do not read or write the project. They are never retried, because a retry could assign the same thing twice. See [Safety policy](safety.md#org-assignment-and-agentforce-commands).

## Known gaps

- An unknown `-b` user aborts `org assign permset` before anything is assigned. For `org assign permsetlicense` it only fails that user's pairs. Pick one behavior and align the other.
- A permission set that is already assigned is a failure, not a success with a warning. `permsetlicense` treats the same situation as a success.
- The text failure line (`failed for <user>: <message>`) omits the permission set or license name. `formatAssignments` in `src/format.mjs` builds it, and it could include the name.

## Tests

`test/ops-agent.test.mjs` covers permission set assignment per user and name, the default user and username escaping, the unknown-user abort, and the license warning and missing-license failure. `test/rewrite.test.mjs` covers the `sf org assign` rewrites, and `test/sf-json.test.mjs` covers the partial-success envelope.

## See also

- [Agentforce agents](agentforce.md): the agent commands, which often need an agent user with the right permission sets.
- [Safety policy](safety.md): the effects of these commands and the approval gate.
