-- A review request's items, as Gatecrasher's card has them: each item's id and its proposed
-- fields (the keys an approved item may edit). A review's answer is checked against these,
-- never against the card's payload. '[]' for every other kind.
ALTER TABLE shown ADD COLUMN items TEXT NOT NULL DEFAULT '[]';
