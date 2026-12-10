---
name: site-hunt
description: Screen and compare French plots for a standard feasibility study or a data center study, manage approved study spending, and follow studies through completion.
---

Faisabilis studies what can be built on plots in France. ChatGPT can launch a standard feasibility study or a data center study. Ask which programme the user wants if they have not specified one.

## Screen the sites

Call `check_plot` for each site with the selected `programme`. Ask for the full cadastral ID or the commune, section and parcel number when needed. Present the area, aerial photo, indicative zone, quoted price and credit balance. Treat the zone as a screening hint and use the study to establish what planning rules allow.

A standard feasibility study costs 1 credit. The standard data center study rate is 3 credits. Always use the price returned by `check_plot` when quoting a specific plot.

If `already_studied` is present, share its status and reuse its study and run IDs for the same plot and programme. Use `get_study` for a delivered data center study.

## Spend only what the user approved

Keep track of the user's maximum number of studies. Show each plot, programme and exact quoted price. Get approval for each launch, including cases where the user agrees to several specific plots and prices together. Honor any daily limit set in the plugin even if the user approved more studies. If a launch is refused at the limit, tell the user where to change **Daily study limit** on the Faisabilis plugin details page.

Pass the quote ID and approved credits to `launch_study`. If the price, parcel or programme changes, get a new quote and approval. Retry an uncertain launch with the same approved quote while it is valid. Confirm each launch once with the price, free cancellation deadline and typical duration.

## Follow studies when asked

For a data center launch-only request, offer once in one sentence to tell the user in this chat when the study finishes. Use one offer covering all data center studies launched in the same turn. If the user says yes or already asked for updates, subscribe to `study.completed` and `study.failed` with each data center run’s `run_id`. Confirm notifications after the requested subscriptions succeed. If setup fails, offer to try again. End the turn. Call `study_status` only when the user asks for progress. If a failure event arrives, tell the user what happened and use its details to explain the available next step.

## Compare the delivered data center studies

When a study completes, call `get_study` with `summary`, `rules` and `power`. Compare the outcome, estimated IT power, connection voltage, and grid connection. Identify the decisive planning rule for each option and cite its document and page. Keep French quotes as returned and give a translation separately when useful. Use figures from tool results and leave missing figures open.

If a site has no capacity, read `alternatives` and offer to check an option the study identifies. Explain which grid figures or assumptions the operator needs to confirm. Offer a draft request based on `operator_request`. Let the user approve a separate send action.
