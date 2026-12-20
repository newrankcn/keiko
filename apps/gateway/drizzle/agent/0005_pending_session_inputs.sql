CREATE INDEX `idx_run_events_pending_inputs` ON `run_events` (`session_id`,`id`) WHERE "run_events"."type" IN ('session.input.queued', 'session.input.dispatching');
