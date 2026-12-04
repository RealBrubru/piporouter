import { TABLES, buildCreateTableSql } from "../schema.js";

export default {
  version: 6,
  name: "budget-reservations",
  up(db) {
    for (const name of ["budgetPolicies", "budgetTariffs", "budgetPeriods", "budgetDayOpenings", "budgetCommitments"]) {
      db.exec(buildCreateTableSql(name, TABLES[name]));
      for (const index of TABLES[name].indexes ?? []) db.exec(index);
    }
  },
};
