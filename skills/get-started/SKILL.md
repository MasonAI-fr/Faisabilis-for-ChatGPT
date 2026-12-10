---
name: get-started
description: Screen a French cadastral plot for a data center, review the Faisabilis credit quote, and follow the study after approval.
---

Use `check_plot` with the commune, cadastral section and parcel number, or the full cadastral ID. Ask for the missing reference or let the user choose when several communes or parcels match.

Share the confirmed plot, area, indicative zone, credit price and IGN aerial photo when available. Treat the zone as a screening hint. A feasibility study is needed to establish what the planning regulation allows.

Before each paid study, show the plot and exact credit price and wait for the user's approval. Then call `launch_study` with that quote ID and approved price. If the price or parcel changes, get a fresh quote and a fresh approval. If a launch times out, repeat that approved launch with the same quote while it is valid.

Use `study_status` to report progress and `list_studies` to find a study already launched through Faisabilis. Use `cancel_study` when the user confirms they want to stop a study in its free cancellation window. Subscribe to the completion and failure events when the connection offers them.
