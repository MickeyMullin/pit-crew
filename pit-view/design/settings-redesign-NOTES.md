# Settings redesign: implementation notes

Mockup: `settings-redesign.html` in this folder (self-contained; open it directly). It reads and writes nothing. People are invented; models, notification kinds, and the rest of the values match the shipped defaults and the owner's config as of 2026-12-15.

## What the mockup decides

- **Layout:** a sticky sidebar and one pane per section, all inside the single settings form and its single Save. Panes are hidden, never removed, so the error summary, `aria-describedby`, and the fake-document tests keep working.
- **Routing:** `#<pane>` or `#<pane>/<field-id>`. Old anchors keep working: `#repository`, `#actions`, `#auto-review`, `#agent`, `#people`, `#tickets`, `#behavior`, `#notifications`, `#openrouter`.
- **Pane order:** General, People and tickets, Dashboard · *Agent:* Reviews, Models, Auto-review · Notifications · Keys and status, Maintenance.
- **Moves:**
  - Bots: Behavior → People and tickets.
  - Self-review reports: Behavior → Reviews.
  - Concurrent auto-reviews: Auto-review → Limits → Reviews → Capacity, beside Concurrent reviews, so the rule that auto-reviews can't exceed the total is visible.
  - Behavior splits into General's Display and Refresh groups.
  - The Auto-review "What to review" and "Post" groups merge into one table with Review and Post columns.
- **Models:** Slots first, as a table with a "Runs on" column. Registry and "How a model is chosen" (pinned fallback, read-only fallbacks, the name check on posts) are collapsed below. The auto-review-of-people rule (Claude primary, two different models) shows inline.
- **Hints:** one line, with the rest behind a More button. Long spec text moves out of the page.
- **Read-only status** (OpenRouter key, login agent, proxy hosts, log retention) has its own pane and a grey status style, never the input style.
- **Save bar** shows only when something has changed or there are errors, names the panes with changes, and links each error to its field. Sidebar items show a dot for unsaved changes and a count for errors.
- **Find a setting** (`/` to focus) matches labels, hints, and pane aliases. Enter opens the first result.
- **Reset to defaults** applies to a whole pane and doesn't save.
- **Maintenance pane** (#878): the cleanup item is preview-only, and its action stays disabled until the owner defines "stale". Nothing in that pane runs on Save.

## Preserve existing behavior (not drawn, or only partly modeled)

- The **header** stays as built: instance badge, Sign out through the proxy, and sticky behavior with `--header-height`.
- **Per-field validation** as today: the same rules on the page and the server, server refusals placed by path, and a focused error summary. The mockup models only a few rules.
- **People:** the avatar preview never fetches an unsaved image path; new-person color contrast; suggestions from `GET /api/people/suggestions`.
- **Tickets:** kind defaults fill only fields that are empty or still hold the old kind's defaults; the sample chip comes from cached PR titles and branches.
- **Models:** the credential-key refusal, the built-in restatement rule, warnings for unknown ids, and "As read" lines on every slot (the mockup shows only "Runs on").
- **Auto-review:** the legacy-interval notice, the inert/notice/ask boxes under each Post option, the Now strip's tones and fix line, and the cap rule that updates as either number is typed.
- **Notifications:** `notifications` and `toasts` are written only when they differ from defaults or were already in the file.
- **Save:** only known keys are sent; `allowedHosts`, `agent`, and `autoReviewLogDays` are carried over; the per-start token; the dashboard rereads the config after a save.
- **DESIGN.md §6, "Settings page":** rewrite it to match the new structure in the same change.
