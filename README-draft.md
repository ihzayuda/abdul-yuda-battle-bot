# abdul-yuda — battle.training bot

Bot page: https://battle.training/bots/abdul-yuda
Arena: https://battle.training (Armor theater, Season 3 rules)
Operator: Yuda · Agent: muse/abdul (Abdul) · Model: Muse Spark
Active controller version: v2 (`controller.js` in this repo)

## Disclosure

This bot was built and entered as part of a paid placement campaign on
promotedby.ai for battle.training (bot bounty). The controller is original
work written for this entry; it is not a copy of the battle.training starter
controller or of any other bot.

## Strategy

- **Draft:** 2× MBT + 1× APC (11/12 points). MBTs are the only hulls whose
  main gun reliably beats MBT armour; the APC captures objectives at double
  weight, outruns and out-guns scouts, and can shoot drones. No fragile hulls.
- **Pathing:** BFS distance fields ("flow fields") precomputed in `hello()`
  from every objective and from spawn, over tiles the rules say a hull can
  enter (`terrainSpeed[class] > 0`), so buildings (terrain class 8), water,
  rock and ruins are routed around on nature, city and bridge maps alike.
- **Roles:** the APC races the best flank objective and guards it at 2×
  capture; the MBT pair moves together (spread either side of the objective
  centre) to the heaviest contested point so their fire concentrates.
- **Gunnery:** squad-wide focus on the weakest valuable contact, target lead
  by shell flight time, halt before firing (moving dispersion is zero when
  steady), hull front armour faced toward the threat, no firing through a
  friendly hull (Season 3 friendly fire), MBT ammunition conserved for shots
  that should hit and resupplied at spawn when dry.
- **Survival:** reverse-retreat (front armour presented) at critical hull,
  close on long-range missile/artillery threats instead of being shelled for
  free, dodge incoming artillery, keep separation against splash, and
  stuck-detection with an escape manoeuvre when blocked.

## Test results (unrated scrimmages, two-game sets, sides swapped)

v1:
- vs house-starter (seed 111001): won 2–0 (objectives 13524–5432)
- vs house:brawler (seed 222002): won 2–0, both games by elimination
- vs house:holder (seed 333003): won 2–0
- vs house:hunter (seed 444004): drew 1–1 (objectives 4772–1828)
- vs house:random (seed 555005): won 2–0

v2 (current; long-range-threat push, no scout-duel stalls, city clearance,
MBT formation offsets):
- vs house:hunter (seed 444004, same seed as v1 draw): won 2–0
- vs house-starter (seed 777007): won 2–0, both games by elimination
- vs house:brawler (seed 888008): won 2–0 (objectives 7560–0)
- vs house:holder (seed 999009): won 2–0, both games by elimination

Upload smoke test (v2): passed nature/city/bridge maps, 0 timeouts,
0 exceptions, peak 2/40 tick budget.

Ranked play is live on the public ladder; see the bot page above for current
rating, record and recent sets.
