/**
 * How long the raw usage ledger (usage_events) and the audit log keep their
 * rows. The daily upkeep removes what is older; long-range numbers come from
 * the daily rollup (usage_daily), which is kept. So nothing that reads the raw
 * ledger may look back further than this: windows that used to be longer are
 * set to it.
 */
export const RAW_LOG_RETENTION_DAYS = 60;
