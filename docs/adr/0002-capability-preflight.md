# Refuse a task runtime the host cannot honour, before the run starts

A template may name a provider, model, reasoning effort, token cap, or agent preset that this host cannot honour. Such a combination is rejected at preview and again at create, and the same check runs once more before a run starts, because the provider registry can change in between. A missing provider fails with `PIPELINE_PROVIDER_UNAVAILABLE`; a provider that cannot take a requested option fails with `PIPELINE_CAPABILITY_UNAVAILABLE`. The alternatives were to pass unsupported fields and let them be ignored — silently running on the wrong model — or to let the first task fail after the run had already been recorded. Neither is acceptable for a template, which is durable host data every Session can start: a graph this host cannot run should never enter the catalog, and a run that cannot start should fail before it writes its records.

**Consequences**

- A model id itself cannot be verified here — only the provider's capability to accept one. A model the provider's wire API rejects surfaces later as that task's `error`, carrying the provider's own message.
- Changing providers or removing one can invalidate an existing template; the failure appears at the next run start, not when the registry changed.
