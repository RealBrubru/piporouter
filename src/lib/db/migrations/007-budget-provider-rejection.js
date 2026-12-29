import { TABLES, buildCreateTableSql } from "../schema.js";

export default {
  version: 7,
  name: "budget-provider-rejection",
  up(db) {
    const current = db.get("SELECT sql FROM sqlite_master WHERE type='table' AND name='budgetCommitments'");
    if (current?.sql.includes("'provider_rejected'")) return;

    const replacement = "budgetCommitments_v7";
    const columns = Object.keys(TABLES.budgetCommitments.columns).join(", ");
    db.exec(buildCreateTableSql(replacement, TABLES.budgetCommitments));
    db.exec(`INSERT INTO ${replacement} (${columns}) SELECT ${columns} FROM budgetCommitments`);
    db.exec("DROP TABLE budgetCommitments");
    db.exec(`ALTER TABLE ${replacement} RENAME TO budgetCommitments`);
    for (const index of TABLES.budgetCommitments.indexes) db.exec(index);
  },
};
