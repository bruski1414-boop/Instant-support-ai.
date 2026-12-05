"use strict";

function createDisablePaymentConnectionHandler({ db }) {
  return async function disablePaymentConnectionHandler(req, res, next) {
    let client;
    let transactionOpen = false;
    try {
      client = await db.connect();
      await client.query("BEGIN");
      transactionOpen = true;
      const disabled = await client.query(
        "UPDATE organization_payment_connections SET status='disabled',updated_at=now() WHERE organization_id=$1 RETURNING organization_id",
        [req.actor.organization_id],
      );
      if (!disabled.rowCount) {
        await client.query("COMMIT");
        transactionOpen = false;
        return res.status(404).json({ error: "No payment connection is configured for this hotel." });
      }
      await client.query(
        "INSERT INTO audit_logs(organization_id,actor_user_id,action,target_type,target_id) VALUES($1,$2,'payment_connection.disabled','organization_payment_connection',$1)",
        [req.actor.organization_id, req.actor.user_id],
      );
      await client.query("COMMIT");
      transactionOpen = false;
      return res.json({ disabled: true, status: "disabled" });
    } catch (error) {
      if (client && transactionOpen) {
        await client.query("ROLLBACK").catch(() => {});
        transactionOpen = false;
      }
      return next(error);
    } finally {
      client?.release();
    }
  };
}

module.exports = { createDisablePaymentConnectionHandler };
