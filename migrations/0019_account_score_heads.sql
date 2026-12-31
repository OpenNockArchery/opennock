-- Sign-in fetches complete entries for the account, including the deletion
-- records that stop a device from reviving a reassigned paper score.
CREATE INDEX aggregate_account_score_heads ON aggregates(generation,entry_id)
 WHERE collection='scores';
