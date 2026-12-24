# Wreckterra roadmap

A goal under **Decided** comes from a ruling or from this repository's own documents. Goals are in order. A goal added
later under **Proposed** comes after them, and the owner may strike it. Check what is already live and what is in an open
pull request before you plan, because this page says where the product is going and not what is built. Each task should
change something a player can see, do or rely on.

**How far to go:** on 2026-12-24 the owner asked for better graphics, look, feel, interface and gameplay, and left the
choices to whoever plans and builds. So a better-looking or more enjoyable round is reason enough for a task. Judge
from the round as a player sees it: is it clear what to do, does it look good, is it fun, where would I stop? A play
report, where there is one, has pictures of it. Plan one or two tasks at a time, the ones a player gains most from,
and leave a goal alone once it is reached. If every goal here is reached, plan nothing.

**Who it is for:** someone with a phone and five minutes who wants to wreck cars in a city they know.

## Decided

1. **Drive on from one real square into the next.** World Drive starts with one car and no bots, and loads the next square
   of the real map before the car reaches it. Then come encounters along the way and longer trips. Missing map data stops
   the car safely and is never replaced by invented streets. First slice: WRECK-T26.
2. **Every match feels good on a phone.** `plan/feel-checklist.md` is the bar: something to fight in ten seconds, hits that
   land, real danger, a match under five minutes, a steady frame rate in Safari. A line that a real device misses is the
   next task.
3. **A reason to return.** Mastery, the city passport and favourite places make a second city worth playing after the first,
   and no progress is lost to a closed tab.
4. **Play with other people, last.** Online play starts only once the solo game is good, and only with an authority that
   survives loss and reconnects.
5. **Challenge a friend to a city.** A link opens the same place, car and difficulty, with the winning time to beat. The
   link is live (WRECK-T39); do not redo it.
6. **Bots that fight in different ways.** A match has three kinds of bot that a player can tell apart from across the
   street and beats in different ways. The gunner is live and the Rammer is WRECK-T43, so one more kind reaches this goal.
7. **Every hit tells you something.** A player always knows who hit them, from where, and what they just did, and a wreck
   feels bigger than a scratch. Players who asked for less motion or no sound still get all of it. The full-screen match
   with its new panels and pause, the marks that point to an attacker, named wrecks, the numbers after a match, the
   engine sound and the calmer Easy level are the work of December 2026; do not redo those.
8. **Each city looks like itself.** Someone who sees a picture from two tour cities can tell which is which, by light,
   colour, streets and buildings. The new cars, smoke, fire, afternoon light, shop fronts and crosswalks are the work of
   December 2026; do not redo those. The streets and the shapes of the buildings stay real, and a phone keeps its steady
   frame rate.
9. **One more match.** After a match the player sees one clear thing to try next, such as a medal not yet earned, a city
   not yet won or an own best time to beat, and starts it with one tap. New records are new entries beside the saved
   progress. They stay on the device, and what is saved today keeps its entries and its format.

## Always true

- Original cars, drivers, names, sounds and art, and real cities from OpenStreetMap with its attribution.
- The same seed and the same driving replay the same match. A change to Normal, Hard or Training rules is the stated point
  of its task and never a side effect.
- What a player did is saved on the device only.

## Not now

- A paid service. That needs the owner's approval first.
- Accounts, collecting player data, or a shared leaderboard and how it scores. Those stay with the owner.
- Anything copied from an existing game.
- README or cleanup work of its own. It goes in the task that makes it necessary.

## Reserved records

The first release is a mobile-first solo Central Park combat prototype. Its initial six implementation tasks remain held until their recorded runner, App, CI and onboarding prerequisites are verified. Repository starter work is preparation, not gameplay credit.

File later implementation records when their actual runtime callers exist. The following reserved task records preserve the agreed design and dependencies; they are proposed expansion work, outside the dispatch plan. Do not infer dispatch authority or reuse their reserved IDs.

Status (2026-12-03): WRECK-T3 and WRECK-T4, which these records depend on, are retired (superseded by WRECK-T11 and WRECK-T12). WRECK-T7's remaining scope was rewritten for the current code as WRECK-T22 (favourites, shared city builds and distinct failures), and curated real cities are covered by WRECK-T19. WRECK-T8 and WRECK-T9 are not part of the next slice. When their frontier is ready, re-file them against the current callers, with WRECK-T12 in place of WRECK-T4 and WRECK-T22 in place of WRECK-T7, rather than dispatching these records.

Status (2026-12-22): WRECK-T8's first bounded slice is re-filed against the current callers as WRECK-T26 (plan/tasks.d/WRECK-T26-world-drive-into-neighbouring-real-squares.yaml). It is a bot-free World Drive that loads neighbouring live squares one at a time. The record below stays reserved for the later work: encounters, origin shifts within one sim, and chunk workers.

### WRECK-T7-search-and-custom-arenas.yaml

```yaml
- id: WRECK-T7
  title: Prepare bounded custom arenas from searched or pinned real locations
  repo: wreckterra
  depends_on:
    - WRECK-T3
    - WRECK-T4
  priority: 1.1
  type: implement
  verify: auto
  principles:
    tdd: strict
  budget_usd: 30
  risk: high
  band_meaning: span
  origin: operator-request#wreckterra-console-product-2026-10-25
  files:
    - src/maps/discovery.ts
    - src/maps/jobs.ts
    - src/maps/compiler.ts
    - src/game/MapPicker.tsx
    - src/App.tsx
    - tests/unit/location-jobs.test.ts
    - tests/e2e/location-picker.spec.ts
  status: queued
  dispatch_hold: true
  attempts: 0
  rationale: The operator authorized a mobile-first original-IP real-location combat game built by Remudero through Console. Existing repo ID 1432832754 must be adopted. This initial plan is held until the actual runner/App/bootstrap gates are verified; release only the accepted frontier, preserving existing jobs and budgets.
  design: After curated compiler proof, offer explicit-submit policy-compliant search/drop-pin, private favorites and preview likeness/size/adaptations. Use a replaceable geocoder and source adapter, existing resources, bounded jobs/canonical-key dedupe/cache. No default public Nominatim autocomplete or bulk public tile dependency. Distinguish cached/queued/ready/simplified/unsupported/retryable-error with full immutable manifests and observed/inferred/authored provenance. No mandatory GPS, home-pin publication, raw search analytics or fabricated empty-success level. Activation requires actual source policy/quotas/capacity receipts within existing caps. The production call-site proof pins requestArena in src/game/MapPicker.tsx; implement that actual runtime integration, never a comment or unused wrapper.
  acceptance:
    - claim: concurrent requests for one location share one bounded generation job
      proof: "unit test: WRECK-T7: concurrent requests for one location share one bounded generation job"
    - claim: unsupported data provider errors and measured emptiness remain distinct
      proof: "unit test: WRECK-T7: unsupported data provider errors and measured emptiness remain distinct"
    - claim: favorite places remain private and accessible without progression
      proof: "unit test: WRECK-T7: favorite places remain private and accessible without progression"
    - claim: the playable runtime consumes the implemented mechanism
      proof: "grep: requestArena( in src/game/MapPicker.tsx"
  falsifier: Remove the corresponding input, identity, invariant, source validation or evidence guard independently. Its discriminating unit/browser proof must fail and pass on restoration. Confirm actual nonzero test counts; pin artifacts and compare the same units. Physical-device and live deployment receipts remain separate from fixtures.
```

### WRECK-T8-world-drive-streaming.yaml

```yaml
- id: WRECK-T8
  title: Explore streamed real geography with safe cell frontiers and checkpoints
  repo: wreckterra
  depends_on:
    - WRECK-T7
    - WRECK-T5
  priority: 1.1
  type: implement
  verify: auto
  principles:
    tdd: strict
  budget_usd: 30
  risk: high
  band_meaning: span
  origin: operator-request#wreckterra-console-product-2026-10-25
  files:
    - src/maps/streaming.ts
    - src/maps/chunks.worker.ts
    - src/maps/coordinates.ts
    - src/game/WorldDrive.tsx
    - src/progress/profile.ts
    - tests/unit/world-streaming.test.ts
    - tests/e2e/world-drive.spec.ts
  status: queued
  dispatch_hold: true
  attempts: 0
  rationale: The operator authorized a mobile-first original-IP real-location combat game built by Remudero through Console. Existing repo ID 1432832754 must be adopted. This initial plan is held until the actual runner/App/bootstrap gates are verified; release only the accepted frontier, preserving existing jobs and budgets.
  design: Stream active/warm/eviction rings and connected road/path expeditions, not the planet at once. Predict prefetch from speed and measured load latency; use local metric frames, atomic origin shifts, buffered seams/shared portal identities and stable source snapshots. Verify collision/navigation before entry, GPU uploads bounded; unloaded frontier safely stops/checkpoints and offers retry/route/fast travel. Water/ocean/polar/data gaps use explicit transitions or unsupported outcomes, never invented real roads. Cache eviction preserves unique progress/manifests and does not duplicate encounter rewards. Optional local encounter bubbles. Test thousands of cells/reversals/antimeridian/pause/source-revision/save; no unbounded memory/data or new provisioned runtime. The production call-site proof pins enterVerifiedCell in src/game/WorldDrive.tsx; implement that actual runtime integration, never a comment or unused wrapper.
  acceptance:
    - claim: a missing streamed cell stops the car before unverified terrain
      proof: "unit test: WRECK-T8: a missing streamed cell stops the car before unverified terrain"
    - claim: origin shifts seams and cache eviction preserve bounded simulation
      proof: "unit test: WRECK-T8: origin shifts seams and cache eviction preserve bounded simulation"
    - claim: checkpoint resume and repeated encounters cannot duplicate progress
      proof: "unit test: WRECK-T8: checkpoint resume and repeated encounters cannot duplicate progress"
    - claim: the playable runtime consumes the implemented mechanism
      proof: "grep: enterVerifiedCell( in src/game/WorldDrive.tsx"
  falsifier: Remove the corresponding input, identity, invariant, source validation or evidence guard independently. Its discriminating unit/browser proof must fail and pass on restoration. Confirm actual nonzero test counts; pin artifacts and compare the same units. Physical-device and live deployment receipts remain separate from fixtures.
```

### WRECK-T9-online-authority-foundation.yaml

```yaml
- id: WRECK-T9
  title: Validate the later online authority against loss reconnect and deployment boundaries
  repo: wreckterra
  depends_on:
    - WRECK-T4
    - WRECK-T7
  priority: 1.1
  type: implement
  verify: auto
  principles:
    tdd: strict
  budget_usd: 30
  risk: high
  band_meaning: span
  origin: operator-request#wreckterra-console-product-2026-10-25
  files:
    - src/network/protocol.ts
    - src/network/authority.ts
    - src/sim/contracts.ts
    - tests/unit/network-authority.test.ts
    - docs/online-spike.md
  status: queued
  dispatch_hold: true
  attempts: 0
  rationale: The operator authorized a mobile-first original-IP real-location combat game built by Remudero through Console. Existing repo ID 1432832754 must be adopted. This initial plan is held until the actual runner/App/bootstrap gates are verified; release only the accepted frontier, preserving existing jobs and budgets.
  design: Keep solo local authority and implement a bounded later-online comparison with existing-host capacity evidence, not an unconditional new room service. Clients send inputs; server owns movement validation/damage/pickups/encounters/rewards and exact map/rules versions. Do not assume all browser calculations replay identically. Evaluate current Vercel WebSocket duration/instance coordination and a reversible dedicated-room option only within authorized resource caps; no obsolete blanket WebSocket claim and no spare Redis inference from signaling. Inject loss/latency/reconnect/owner failure/deploy and duration crossing, one fenced room owner, idempotent rewards and reliable snapshots. Do not claim multiplayer shipped from an adapter.
  acceptance:
    - claim: reconnect and owner changes preserve one authoritative room
      proof: "unit test: WRECK-T9: reconnect and owner changes preserve one authoritative room"
    - claim: clients cannot self award damage pickups or progression
      proof: "unit test: WRECK-T9: clients cannot self award damage pickups or progression"
    - claim: network peers reject mismatched map rules and protocol versions
      proof: "unit test: WRECK-T9: network peers reject mismatched map rules and protocol versions"
  falsifier: Remove the corresponding input, identity, invariant, source validation or evidence guard independently. Its discriminating unit/browser proof must fail and pass on restoration. Confirm actual nonzero test counts; pin artifacts and compare the same units. Physical-device and live deployment receipts remain separate from fixtures.
```

