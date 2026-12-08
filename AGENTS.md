# Virtuous data authority

The database is the single source of truth for all Virtuous project data. The website, bot, desktop Companion, and WoW addon are clients or synchronized caches. Reuse existing authenticated data APIs before introducing duplicate records, hardcoded mappings, or manual configuration. Character ownership and Main/alt relationships must derive from database records, never matching character or Discord display names. Live game presence is an observation to combine with database identity; missing client data must not delete authoritative records.
