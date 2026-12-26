-- An empty result means that every wallet agrees with both the ledger and open payments.
WITH journal AS (
    SELECT wallet_id, sum(available_delta) AS available, sum(reserved_delta) AS reserved
    FROM ledger GROUP BY wallet_id
), holds AS (
    SELECT wallet_id, sum(amount - captured) AS reserved
    FROM payments WHERE status IN ('reserved', 'partial') GROUP BY wallet_id
)
SELECT w.id, w.available, w.reserved,
       coalesce(j.available, 0) AS ledger_available,
       coalesce(j.reserved, 0) AS ledger_reserved,
       coalesce(h.reserved, 0) AS payment_reserved
FROM wallets w
LEFT JOIN journal j ON j.wallet_id = w.id
LEFT JOIN holds h ON h.wallet_id = w.id
WHERE w.available <> coalesce(j.available, 0)
   OR w.reserved <> coalesce(j.reserved, 0)
   OR w.reserved <> coalesce(h.reserved, 0);
