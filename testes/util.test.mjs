import test from "node:test";
import assert from "node:assert/strict";
import { rotuloBackup } from "../js/util.js";

const agora = new Date(2026, 11, 29, 8, 0).getTime();

test("botão de backup diz há quantos dias foi o último", () => {
  assert.equal(rotuloBackup(0, agora), "💾 Backup");
  assert.equal(rotuloBackup(new Date(2026, 11, 29, 7, 0).getTime(), agora), "💾 Backup (hoje)");
  assert.equal(rotuloBackup(new Date(2026, 11, 28, 23, 0).getTime(), agora), "💾 Backup (ontem)");
  assert.equal(rotuloBackup(new Date(2026, 11, 20, 23, 0).getTime(), agora), "💾 Backup (há 9 dias)");
});
