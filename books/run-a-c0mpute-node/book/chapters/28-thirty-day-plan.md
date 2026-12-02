# 18. A 30-day plan

## Week 1: one owned node

- Install on a machine you own (Chapter 4). `c0mpute bench`, `c0mpute name`, `c0mpute node link`.
- Set a payout address and test it with a small withdrawal when you have one (Chapter 7).
- Turn on alerts (Chapter 8). Put the egress guard in if you want the apps role (Chapter 9).
- Start your cost sheet: measure idle and busy watts at the wall.

## Week 2: learn what sells

- Read `infernetprotocol.com/api/v1/pricing` daily. Which models are busy? Which are scarce?
- Serve one model that pays more than the default and that fewer nodes serve.
- Set an operator price at about 2x your busy cost (Chapter 13). Write down the number and the date.
- Check `c0mpute fleet earnings` and `infernet payout list`. Separate paid credits from free jobs.

## Week 3: dry-run a rental

- Do not rent yet. Write the autoscale config for the box you would rent, with `dry_run = true`, `payback_multiple = 5` and a `[billing]` section (Chapters 15 and 16).
- Run `c0mpute autoscale run` and read what it would have done. Would it have rented? How often? At what cost?
- Fill in the worksheet in Appendix B with the rent you would pay and the demand the dry run saw.

## Week 4: decide

- If your owned node is busy with **outside** paid work, jobs are waiting for your model, and the worksheet clears 2x at a utilisation you have actually observed: rent **one** box, small top-up, autoscale live, billing guard on.
- If not: keep the owned node, keep the dry run, and check again next month. Not renting is a perfectly good outcome. It means the math worked.

## Every week after

- Reconcile: provider invoices and top-ups versus outside earnings, per node tag.
- Adjust price one step at a time (Chapter 13).
- Destroy anything that has not cleared 1x in two weeks.
- Grow only when the 5x rule passes.
