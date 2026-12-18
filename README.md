# Alcovia tools service

## Run

```sh
npm install
npm start
```

The HTTP service listens on port `3000` (`PORT` overrides it). `GET /tools` lists the eight tool schemas; call tools with `POST /tools/<name>`. `POST /reset` restores runtime state. Set `STATE_DIR` to isolate persisted state and `DATA_DIR` to select a dataset directory.

## Data notes and decisions

The source set contains 15 students, 15 parents, 3 coaches, 14 roadmaps, 69 session rows, 57 progress entries, and 24 FAQs. Parent and coach links agree with student records. Exceptions: ST015 has no roadmap; session S057 is duplicated exactly; S006 is still marked scheduled despite its past time and note saying it happened; one progress student ID has inconsistent case and three progress dates use DD/MM/YYYY. Two FAQ subjects conflict. For duplicate FAQ questions the newest `updated_at` wins; family callers cannot see internal FAQs. Missing roadmaps and unparseable dates are not guessed. Duplicate sessions are deduplicated in reads. Session lists never include internal notes.

`meta.json` is the only clock. Date ranges are inclusive. Rescheduling requires a scheduled future session, 12 hours' notice, a future time without a same-student collision, and fewer than three successful reschedules in the current month (the latest rescheduling FAQ). Teens may act for themselves, parents for linked students, and coaches for assigned students. Only teens and parents may reschedule. Escalations and feedback are persistent JSONL action records and send nothing. Source JSON is read-only; state and `actions_log.jsonl` live in `.runtime` by default. Tests use separate temporary state directories.

## Known assumptions and limitations

The FAQ with the newest update is treated as authoritative where same-question entries conflict. FAQ search uses deterministic token matching, not semantic search. The dataset does not clarify whether coaches may file feedback or escalations, so assigned coaches are allowed to do so. `/reset` is intended for the assignment's local/test service and has no authentication because none is specified. Runtime state is a local JSON file; it is suitable for this single-process take-home service, not multi-process deployment.
