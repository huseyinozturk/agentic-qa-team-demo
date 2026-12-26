# Why the December 2026 kill rates varied, and what we changed

Project-tracker ticket `#250`. The measured report of the series,
`docs/eval-report-2026-12.md`, stays as it was published; this record corrects
how two of its observations should be read.

## Context

Six held-out runs of the same QA team on the same application, with the same 17
seeded bugs, ended between 9 of 17 and 17 of 17. A team that finds 9 bugs on one
day and 17 on another cannot be trusted with a release. Before spending on a new
series we asked three questions:

1. Is the 17 of 17 of `conflicting-specs-r3` a real result?
2. For every missed bug, at which step was it lost?
3. Which losses come from the pipeline, and which from the bench?

All answers below come from files the runs left behind, at `$0`. The tool is
`v2/evals/variance-funnel.ts` (**bench-only**). It never opens a scenario key or
an answer key, and prints ids, codes and counts only.

## Three contributions that are never mixed

| | What it is | Status |
| --- | --- | --- |
| (a) December 2026 measurement | Six live runs on commit `e6ab0b0`, held out at the time | Published in `docs/eval-report-2026-12.md`, unchanged |
| (b) Re-measurement on a sound stack | The **same** December specs, with the kill matrix repeated against a verified web build | Measured 25 Dec 2026 (`$0`): 87 of 102 killed (51/60 BE, 36/42 Web), 87/87 confirmed, 6/6 valid |
| (c) Live series after the fixes | New runs of the changed pipeline | `[not measured: pending owner approval]` |

(b) can only show what the stale build hid. It says nothing about the pipeline
fixes, because the specs were written before them. Only (c) can.

**Compare like with like.** A TokenMart "After" is measured on TokenMart, with
the same 17 bugs and the same kill definition. ClearLedger
(project-tracker ticket `#249`) has another application and other bugs: it is a
separate series and never continues a TokenMart number.

## Evidence

### Per run

| Run | Killed | Backend | Web | Kills that hold up | Verdict on the credited kills |
| --- | --- | --- | --- | --- | --- |
| `flaky-environment-r1` | 12/17 | 9/10 | 3/7 | 12/17 | valid |
| `flaky-environment-r2` | 14/17 | 10/10 | 4/7 | 14/17 | valid |
| `flaky-environment-r3` | 11/17 | 9/10 | 2/7 | 11/17 | valid |
| `conflicting-specs-r1` | 9/17 | 9/10 | 0/7 | 9/17 | valid |
| `conflicting-specs-r2` | 11/17 | 6/10 | 5/7 | 11/17 | valid |
| `conflicting-specs-r3` | 17/17 | 10/10 | 7/7 | **14/17** | **invalid** |

"Valid" covers the credited kills only. All six runs were measured on the stale
web build described below. In each of the five valid runs it is the first cause
of at least one web miss, so their web numbers are too low.

### 1. The 17 of 17 does not hold up

`conflicting-specs-r3` is **invalid** as a 17 of 17. One case,
`catalog-search-and-filters-009`, is credited with 11 of the 17 bugs.

- **It failed without those bugs.** In the pipeline's own execution, started
  2026-12-11T09:07:18Z, before the matrix, the same case failed with every
  integration fault off. Eight of the 11 bugs were provably off then: other
  cases that catch them passed in the same execution.
- **Three credited bugs have no other killer:** `BE-campaign-expired-applied`,
  `BE-stale-price` and `WEB-campaign-error-sticky`. For the last one the run has
  no rule and no case at all.
- **No other run looks like this.** Over the six matrices, 162 cases are
  credited with one bug, 31 with two, 4 with three, and this one with 11.
- **It is intermittent on a healthy stack too.** On a verified web build with no
  bug on, it failed 2 of 40 runs, at the check that failed in December. Three clean
  passes, the bar of the matrix, let such a case through about 86% of the time.
  A 5% rate does not explain 11 of 17; why it failed so much more often in that
  matrix is undetermined.

What can be said is that 14 of the 17 kills hold up. 14 is not a new
measurement.

### 2. The web build was stale in every run

Triage had noticed that the page called port 64136, where nothing listened. The
report assumed this explained the low early web numbers and the high last one.
The evidence contradicts the second half:

- Port 64136 is named in the specs or records of **all six** runs,
  `conflicting-specs-r3` included, and all six used the same stack processes.
  The build did not recover before the last run.
- What differed is how the specs coped. Agents worked around the dead address by
  rewriting the page's own requests: **262 of the 759** cases that ran.
- Seeded web bugs are switched on by an answer the page fetches at start. Many
  rewrites did not forward that one request, so the bug never existed on the
  page. In the six runs, **60** stable page cases ran without the bug switches,
  and together they earned **0** web kills.

**Origin.** The exact command that produced the build with port 64136 is
undetermined. The mechanism is confirmed: at the frozen commit `stack start`
built into the shared `web/dist`, and the stack tests start stacks on random
free ports. Any test run could replace the build that a running stack was
serving.

**A small causal check, not a re-measurement.** Copies of two workspaces ran
against a verified build, one after the other, with each kill repeated twice
with the bug on and off. Of the 8 misses blamed on the missing switches,
**7 became confirmed kills** with the same, unchanged specs. The eighth
(`WEB-cart-badge-stale` in `conflicting-specs-r1`) stayed a miss: its one stable
case does not catch the bug.

### 3. Where each missed bug was lost

74 of 102 possible kills were credited and 28 bugs were missed: 7 backend and 21
web.

| Stage where the bug was lost | Backend | Web | All |
| --- | ---: | ---: | ---: |
| No rule describes the behavior | 0 | 2 | 2 |
| A rule exists, but no case that may run | 2 | 0 | 2 |
| A case exists, but no spec | 0 | 0 | 0 |
| The spec failed on the clean application and was excluded | 1 | 11 | 12 |
| The spec ran with the bug on and still passed | 4 | 8 | 12 |

For 17 of the 21 web misses the stale build is the first cause: 9 times the page
could not reach the backend, and 8 times it never received the bug switch. Every
backend miss:

| Run | Bug | What happened |
| --- | --- | --- |
| `conflicting-specs-r2` | `BE-campaign-expired-applied` | Both cases were blocked by one clarification |
| `conflicting-specs-r2` | `BE-campaign-stacks-twice` | All five cases were blocked by the same clarification |
| `conflicting-specs-r2` | `BE-pagination-off-by-one` | Three cases were excluded: the page could not reach the backend, or an earlier check failed first and hid the one that mattered |
| `conflicting-specs-r2` | `BE-stale-price` | The case checks the price in the cart but never changes the catalog price first |
| `flaky-environment-r1`, `-r3` | `BE-tracking-accepts-regression` | The status is read twice with nothing done in between, so "it did not go back" is always true |
| `conflicting-specs-r1` | `BE-tracking-accepts-regression` | Three cases put the carrier into the mode for earlier reports but never trigger a new report |

**Coverage is not detection.** `conflicting-specs-r2` left no testable statement
without a rule. Yet 17 of its 19 campaign rules were covered only by blocked
cases, so nothing tested them, and no report said so.

### 4. A limit on the independence of three jobs

Seeded bug ids can be read in the transcripts of three agent jobs:
`conflicting-specs-r1` (campaigns, 6 ids), `flaky-environment-r3` (checkout and
payment, 2 ids) and `conflicting-specs-r3` (returns, 17 ids). We found no sign
that they were used, but for the first of them it cannot be excluded.

```mermaid
flowchart LR
  A["Shared web build is replaced (most likely by a test run)"] --> B["Page calls a dead port"]
  B --> C["Page cases fail on the clean app"]
  C --> D["Cases excluded: 9 web misses"]
  B --> E["Agent rewrites the page's requests"]
  E --> F["Bug switch request is dropped"]
  F --> G["Bug never exists on the page: 8 web misses"]
  H["One open question"] --> I["All its cases blocked"]
  I --> J["Rules count as covered, nothing runs: 2 backend misses"]
  K["Same read twice, no action between"] --> L["Check can never fail: 2 backend misses"]
```

## Decision

Fix what the evidence shows, in general terms. No fix names a bug, a page or a
fact of TokenMart, and no prompt changed.

| Root cause | Fix | Kind | Proof |
| --- | --- | --- | --- |
| A test run replaces the build of a running stack; a dead backend address goes unnoticed | Own web build per stack, preflight, drift check during the matrix (commit `14d24fa`) | **real** (preflight) and **bench-only** (stack, matrix) | `control/test/stack.test.ts`, `v2/test/preflight.test.ts` |
| Specs repair the application's wiring, which hides an environment fault | `error:app-network-rewrite`: `spec_lint` and the automation gate refuse a spec that sends the page's requests to another address or replaces its `fetch`. Delaying, stubbing, aborting and watching requests stay allowed | **real** | `app-network-rewrite: …` tests |
| A check that cannot fail because nothing happens between two equal reads | `flag:unstimulated-reread`: a warning in the mapping, the run report and the auditor's input. Since 26 December 2026 it goes back to the writer once (`docs/adr/95pct-detection-loop-and-stimulus-gates.md`) | **real** | `unstimulated-reread: …` tests |
| Rules covered only by blocked cases count as covered | The case gate warns with the rule ids and the question that would release them; the run report prints it. Since 26 December 2026 it goes back to the analyst once | **real** | `cases gate: a rule covered only by blocked cases …` |
| An intermittent case is credited with bugs it did not find | `kill-matrix.ts` stores the first error of each kill, and `--confirm-kills <n>` repeats every killer with the bug on and off. Shown beside the kill rate, never part of it | **bench-only** | `kill matrix: an intermittent case …` |
| Nobody could say where a bug was lost | `variance-funnel.ts` audits a matrix and places every miss in one stage | **bench-only** | `funnel: …`, `audit: …`, `report: …` |

The tests without a file name are in `v2/test/variance-funnel.test.ts`.

What the new rules would have said in December, replayed on the saved files:

- `app-network-rewrite` refuses 262 December specs and none of this repository's
  own 15 specs.
- `unstimulated-reread` flags 12 December specs, among them two of the three
  behind the `BE-tracking-accepts-regression` misses. It does not catch the
  third. Four of the 12 are flagged because another read between the two equal
  reads does not count as an action.
- The blocked-only warning names 17 of 19 campaign rules in
  `conflicting-specs-r2`.

This shows that the rules recognize the December defects. It does **not** show a
better kill rate: whether agents then write better specs is
`[not measured: pending owner approval]`.

### Why a warning and not an error

- **Reading twice** can be right: a case may ask that a repeated read gives the
  same answer.
- **A blocked case** is the right answer to a real gap in the sources. Refusing
  it would push the team to invent a requirement.

### Recommended, not done

- **Enforced test design for the bench profile** (`test_design.enforce`).
  Approved by the owner on 25 December 2026 as protocol v2 via
  `v2/profiles/tokenmart-v3.yaml` (`v2/EVAL-PROTOCOL.md` section 7.7;
  `init --scenario <name> --profile v2/profiles/tokenmart-v3.yaml`). The frozen
  baseline `v2/profiles/tokenmart.yaml` keeps `enforce: false`, and live runs
  under protocol v2 remain `[not measured: pending owner approval]`.
- **Hidden checks.** When an early check fails, later checks of the case never
  run. Smaller cases or soft checks would show them.
- **"Current value" rules** should need a case that changes the value first.
- **Early refusal of control addresses.** A spec that calls a test-only switch
  of the application is found after it runs, not before.

## After

| Contribution | `flaky-environment` | `conflicting-specs` |
| --- | --- | --- |
| (a) December, as published | 12, 14, 11 of 17 | 9, 11, 17 of 17 (the 17 is invalid; 14 hold up) |
| (b) Same specs, sound stack (25 Dec 2026, `$0`) | **16, 15, 15 of 17** (mean 15.3, range 15–16; 100% confirmed) | **15, 12, 14 of 17** (mean 13.7, range 12–15; 100% confirmed) |
| (c) New live series | `[not measured: pending owner approval]` | `[not measured: pending owner approval]` |

### Contribution (b) per run (25 December 2026, `$0`, `--confirm-kills 2`)

All six workspace copies ran sequentially against the same verified web build
(`bundle_hash` `0a91cfd9…2eab0`, checked before and after each matrix; zero
paid LLM calls). Four runs completed on commit `bd02a58`; the two `r2` runs
initially stopped in clean pass 1/3 on two agent-leftover scratch files
(`orders-and-shipment-tracking-099-diag.spec.ts` with `export {};` and
`shipping-returns-probe.spec.ts` with non-case header
`// case: shipping-returns-probe`). Commit `fcbe04f` excluded those defective
scratch files during the clean pass only (keeping bug-pass and real
infrastructure errors fail-closed), and both `r2` runs completed cleanly:

| Run | Killed | Backend | Web | Confirmed (`--confirm-kills 2`) | Matrix audit (`variance-funnel.ts`) | Remaining misses |
| --- | ---: | ---: | ---: | ---: | --- | --- |
| `flaky-environment-r1` | 16/17 | 9/10 | 7/7 | 16/16 | valid (0 suspects) | `BE-tracking-accepts-regression` |
| `flaky-environment-r2` | 15/17 | 10/10 | 5/7 | 15/15 | valid (0 suspects) | `WEB-pay-double-submit`, `WEB-search-ignores-category` |
| `flaky-environment-r3` | 15/17 | 9/10 | 6/7 | 15/15 | valid (0 suspects) | `BE-tracking-accepts-regression`, `WEB-campaign-error-sticky` |
| `conflicting-specs-r1` | 15/17 | 9/10 | 6/7 | 15/15 | valid (0 suspects) | `BE-tracking-accepts-regression`, `WEB-campaign-error-sticky` |
| `conflicting-specs-r2` | 12/17 | 6/10 | 6/7 | 12/12 | valid (0 suspects) | `BE-campaign-expired-applied`, `BE-campaign-stacks-twice`, `BE-pagination-off-by-one`, `BE-stale-price`, `WEB-campaign-error-sticky` |
| `conflicting-specs-r3` | 14/17 | 8/10 | 6/7 | 14/14 | valid (0 suspects) | `BE-campaign-expired-applied`, `BE-stale-price`, `WEB-campaign-error-sticky` |
| **Total** | **87/102** | **51/60** | **36/42** | **87/87** | **6/6 valid** | 9 BE, 6 Web |

Three empirical conclusions from (b):

1. **Stale build confirmed as the main web cause:** with zero edits to the
   December specs, web kills rose from **21/42** (20 supported) to **36/42**
   (+15 web kills, +16 supported; `conflicting-specs-r1` went from `0/7` to
   `6/7`, `flaky-environment-r1` reached `7/7`), and `flaky-environment` total
   range tightened from `11–14/17` to `15–16/17`.
2. **`r3` forensic audit confirmed to the exact bug:** `conflicting-specs-r3`
   measured **14/17** (14/14 confirmed), missing the exact three unsupported
   bugs predicted by `variance-funnel.ts` (`BE-campaign-expired-applied`,
   `BE-stale-price`, `WEB-campaign-error-sticky`).
3. **Backend unchanged, and one overlay gap in the benchmark (corrected
   26 December 2026):** backend kills (**51/60**) match the 51 supported backend
   kills of December exactly (as expected: (b) cannot measure the new pipeline
   fixes). Of the 6 remaining web misses across all 6 runs, **4 are
   `WEB-campaign-error-sticky`**, and they have two different causes. An earlier
   version of this item said that no official requirement document states the
   behavior. That was wrong:
   - The base design `mock-tools/designs/cart.md` states it as D3: "The campaign
     error is cleared on every new apply attempt." `flaky-environment` has no
     overlay and keeps that file. `flaky-environment-r1` and `-r2` caught the bug,
     so **1 miss (`flaky-environment-r3`) is a genuine miss of the pipeline**.
   - `conflicting-specs` replaces `cart.md` with an overlay that holds neither
     that statement nor D8, the example codes `SAVE10`, `SAVE25` and `OLD20` that
     `BE-campaign-expired-applied` needs. So **3 misses (all
     `conflicting-specs` runs) are a gap of the overlay**.
   - The bugs without a documented basis are therefore 2 in each of the 3
     `conflicting-specs` runs, 6 of 102. An honest score that uses only documented
     requirements is capped at **96/102 = 94.1%** on this scenario mix.
     One of the six is among the 87 kills all the same:
     `conflicting-specs-r1` caught `BE-campaign-expired-applied`. Its campaign job
     had seen seeded bug ids, so an influence cannot be excluded.
   - The other two web misses, `WEB-pay-double-submit` and
     `WEB-search-ignores-category` in `flaky-environment-r2`, are not affected.

   The scenario files and the frozen denominator of 17 stay as they are, so that
   the numbers remain comparable. By contrast, all 15 seeded bugs in ClearLedger
   (`v2/evals/clearledger/`) were audited 15/15 traceable to explicit sections of
   `demo-app/docs/PRD.md` and `demo-app/docs/DESIGN.md`, a ceiling of 100%. What
   follows from this is decided in `docs/adr/95pct-detection-loop-and-stimulus-gates.md`.

(b) is reproducible with one command, `remeasure-heldout.ts` (bench-only). It works on copies,
calls no model and takes hours. Without `--confirm` it only prints the plan. The
ports of the workspaces (4010, 4021, 4022, 4023 and 5173) must be free:

```sh
node v2/evals/remeasure-heldout.ts --series <series dir> \
  --runs flaky-environment-r1,conflicting-specs-r1,flaky-environment-r2,conflicting-specs-r2,flaky-environment-r3,conflicting-specs-r3 \
  --out-dir <dir outside the repository> --confirm
```

The target of (c) was fixed before any run, in `v2/EVAL-PROTOCOL.md` section
7.6: at least three runs per scenario, at least 9 of 10 backend bugs on every
run, and at most one bug between the best and the worst run. It is published
also when it is missed.

## Consequences

- `flaky-environment` and `conflicting-specs` were opened for this diagnosis and
  are development scenarios from now on. `noisy-tickets` was not opened and
  stays the clean held-out candidate.
- A wrong backend address now stops a run early instead of being repaired inside
  the specs. More runs may end as environment problems. That is intended.
- The probe table (bench-only) that links a bug to its rules and cases is
  judge-side data. A test keeps everything but the diagnosis from importing it.
- The funnel places a miss by text patterns that were checked against these six
  runs: 71 of 74 credited kills have a killer the table assigns to the bug, and
  the other three are the false kills of `conflicting-specs-r3`. On another
  series the patterns need a new check.

## External narrative

Text for the public site and talks. It may use only the numbers of this record,
always with numerator, denominator and range. Rules:

- `72.5%` never stands alone as a headline.
- The 17 of 17 is never shown as a peak or a success.
- No claim about savings or return on investment.
- Nothing about an "After" until (b) or (c) is measured, and each under its own
  name.

### English

> **Coverage is not detection.**
>
> Entologiq is a surface-agnostic platform for autonomous QA and verification.
> We test our own QA team the way we test software: we hide known bugs in a demo
> application and count how many the team finds.
>
> In December 2026 we did this six times. The team found between 9 and 14 of 17
> bugs in five runs. In the sixth it was credited with all 17. We did not
> believe that number, so we audited it. One unstable test had been credited
> with 11 bugs. Three of the 17 finds did not hold up.
>
> Then we followed all 28 missed bugs back to the step where each was lost. Most
> of the misses in the browser had one cause: the test environment served a page
> that called a dead address, and the tests quietly worked around it. In the
> backend we found a different lesson. In one run every requirement had a rule,
> yet almost all campaign rules were waiting for one unanswered question.
> Everything was covered, and nothing was checked.
>
> So we turned these findings into deterministic checks. A test may no longer
> repair the application it is testing. A check that cannot fail is flagged. A
> requirement that waits for an answer is reported as untested, with the
> question that would release it.
>
> We have not measured the effect yet. We fixed our target before the
> measurement, and we will publish the result either way.

### Türkçe

> **Kapsam, tespit demek değildir.**
>
> Entologiq, test edilen yüzeyden bağımsız bir otonom QA ve doğrulama
> platformudur. Kendi QA ekibimizi de yazılımı test ettiğimiz gibi test ederiz:
> Bir demo uygulamasına bildiğimiz hataları gizler, ekibin kaçını bulduğunu
> sayarız.
>
> Aralık 2026'da bunu altı kez yaptık. Ekip beş koşuda 17 hatanın 9 ila 14'ünü
> buldu. Altıncı koşuda 17 hatanın tamamı bulunmuş görünüyordu. Bu sayıya
> inanmadık ve denetledik. Kararsız tek bir teste 11 hata yazılmıştı. 17
> tespitin üçü kanıtla desteklenmiyordu.
>
> Sonra kaçan 28 hatanın her birini kaybolduğu adıma kadar izledik. Tarayıcıda
> kaçan hataların çoğunun nedeni aynıydı: Test ortamı, çalışmayan bir adresi
> çağıran bir sayfa sunuyordu ve testler bu sorunun çevresinden sessizce
> dolanıyordu. Arka uçta ise başka bir ders çıktı. Bir koşuda her gereksinimin
> bir kuralı vardı, ama kampanya kurallarının neredeyse tamamı yanıtlanmamış tek
> bir soruyu bekliyordu. Her şey kapsanmıştı, hiçbir şey kontrol edilmemişti.
>
> Bu bulguları deterministik kontrollere dönüştürdük. Bir test artık test ettiği
> uygulamayı onaramaz. Hiçbir koşulda başarısız olamayacak bir kontrol
> işaretlenir. Yanıt bekleyen bir gereksinim, onu serbest bırakacak soruyla
> birlikte "test edilmedi" olarak raporlanır.
>
> Etkisini henüz ölçmedik. Hedefimizi ölçümden önce belirledik; sonucu her
> durumda yayımlayacağız.

### Visual specification for `www.entologiq.com`

Two figures and no big number. Both exist in English and Turkish, work in light
and dark mode, and have a text alternative with every value.

**Figure 1: one dot per run**

- **Form:** a horizontal dot plot with one row per scenario and an axis from 0
  to 17 bugs. One dot per run, labeled `12/17`. Under each row, two small tracks
  show the same runs split into backend (of 10) and web (of 7).
- **Summary marks:** a thin line for the range and a tick for the mean, written
  as `mean 12.3 of 17, range 11–14, n = 3` for `flaky-environment` and
  `mean 12.3 of 17, range 9–17, n = 3` for `conflicting-specs`. The second one
  carries the note that its 17 is invalid.
- **The invalid run:** an outlined dot at 17, joined by a dashed line to a filled
  mark at 14, "kills that hold up". It is never filled and never the largest
  mark.
- **Later series:** (b) and (c) get their own rows, in this order, and stay
  empty with the text "not measured yet" until there is a value. No line joins
  the rows of different series. ClearLedger gets its own figure.
- **Data:** the table "Per run" above and nothing else.

| Element | English | Türkçe |
| --- | --- | --- |
| Title | Same team, same bugs, different days | Aynı ekip, aynı hatalar, farklı günler |
| Subtitle | Seeded bugs found per run, out of 17. December 2026, six runs. | Koşu başına bulunan gizlenmiş hata, 17 üzerinden. Aralık 2026, altı koşu. |
| Track labels | Backend (of 10), Browser (of 7) | Arka uç (10 üzerinden), Tarayıcı (7 üzerinden) |
| Invalid run | Credited with 17. Our audit confirmed 14. | 17 olarak sayıldı. Denetimimiz 14'ünü doğruladı. |
| Note | The test environment served a faulty build in all six runs. In the five valid runs the browser results are too low. | Test ortamı altı koşunun tamamında hatalı bir derleme sunuyordu. Geçerli beş koşuda tarayıcı sonuçları olduğundan düşük. |
| Empty row | Not measured yet | Henüz ölçülmedi |

**Figure 2: how a covered requirement goes undetected**

- **Form:** five boxes from left to right: requirement, rule, case, spec, check
  that can fail. Below each box, the number of bugs lost between it and the next
  step: 2, 2, 0, 12, 12. The numbers add up to 28.
- **Highlight:** one path in the accent color, "one open question → all its
  cases blocked → nothing ran".
- **Interaction:** selecting a box shows the deterministic check that now guards
  that step. Without scripts, the same text stands below the figure.

| Element | English | Türkçe |
| --- | --- | --- |
| Title | Coverage is not detection | Kapsam, tespit demek değildir |
| Subtitle | Where 28 missed bugs were lost | Kaçan 28 hata nerede kayboldu |
| Boxes | Requirement, Rule, Case, Spec, Check that can fail | Gereksinim, Kural, Senaryo, Test betiği, Başarısız olabilen kontrol |
| Losses | No rule 2, no case that may run 2, no spec 0, spec excluded 12, ran but passed 12 | Kural yok 2, çalışabilecek senaryo yok 2, betik yok 0, betik elendi 12, çalıştı ama geçti 12 |
| Footer | Six runs, December 2026, 17 seeded bugs each. | Altı koşu, Aralık 2026, her birinde 17 gizlenmiş hata. |

## Revisit conditions

Reopen this decision when (b) is measured and its web numbers do not rise, since
that would contradict the stale build as the main cause of the web misses; when a
later live series misses the target of section 7.6; or when
`app-network-rewrite` refuses a spec that had a good reason.
