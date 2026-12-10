---
name: get-started
description: Check what can be built on a plot in France with Faisabilis and get a quote for the data center study available in ChatGPT today.
---

Faisabilis studies what can be built on a plot in France. The data center study is the programme available in ChatGPT today. Explain that scope when someone asks for a different programme.

Use `check_plot` with the commune, cadastral section and parcel number, or the full cadastral ID. Ask for the missing reference or let the user choose when several communes or parcels match.

Share the confirmed plot, area, indicative zone, credit price and IGN aerial photo when available. Treat the zone as a screening hint. A feasibility study is needed to establish what the planning regulation allows.

Before each paid study, show the plot and exact credit price and wait for the user's approval. Then call `launch_study` with that quote ID and approved price. If the price or parcel changes, get a fresh quote and a fresh approval. If a launch times out, repeat that approved launch with the same quote while it is valid.

After a successful launch, reply once with the launch confirmation, price, free cancellation deadline, and typical duration of about one hour. If the user asked to monitor completion, subscribe to `study.completed` and `study.failed` for that study's `run_id`. End the turn after confirmation and any requested subscriptions. Use the delivered events to follow a study.

Call `study_status` only when the user asks for progress. Use `list_studies` to find a past study on request. Use `cancel_study` when the user confirms they want to stop a study in its free cancellation window.
