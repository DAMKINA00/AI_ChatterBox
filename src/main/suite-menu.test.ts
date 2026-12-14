import assert from "node:assert/strict";
import { test } from "node:test";
import { suiteMenu } from "./suite-menu";

test("single tray keeps all monitor actions and gates update installation on downloaded state", () => {
  const calls: unknown[][] = [];
  const actions = { enable: (on: boolean) => calls.push(["enable", on]), command: (...args: unknown[]) => calls.push(args), check() {}, install: () => calls.push(["install"]) };
  const menu = suiteMenu({ enabled: true, running: true, state: {
    visible: true, topmost: true, characters: true, taskbar: true, startup: true, usageAlerts: true,
    activityAlerts: false, claudeDesktop: true, claudeLoggedIn: true,
  } }, { status: "ready", currentVersion: "1.0.0", version: "1.0.1" }, actions);
  const items = menu.find(i => i.label === "사용량 모니터 설정")!.submenu as any[];
  for (const label of ["모니터 숨기기", "계정별 사용량", "작업표시줄 사용량", "Windows 시작 시 함께 실행", "사용량 데이터 폴더"]) assert.ok(items.some(i => i.label === label));
  // The monitor has no accounts or logins of its own any more: ChatterBox manages them.
  assert.ok(items.every(i => !/Claude (웹|Desktop)|로그인|로그아웃/.test(String(i.label))));
  assert.ok(items.every(i => !String(i.label).includes("Gemini")));
  items.find(i => i.label === "캐릭터 표시").click({ checked: false });
  items.find(i => i.label === "계정별 사용량").click();
  (menu.find(i => i.label === "업데이트하고 재시작")!.click as any)();
  assert.deepEqual(calls, [["characters", false], ["accounts"], ["install"]]);
  assert.equal(menu.find(i => i.label === "업데이트 확인")!.enabled, false);
  const downloading = suiteMenu({ enabled: false, running: false }, { status: "downloading", currentVersion: "1", percent: 25 }, actions);
  assert.equal(downloading.find(i => i.label === "업데이트하고 재시작")!.visible, false);
  assert.equal(downloading.find(i => i.label === "AI 사용량 모니터")!.checked, false);
});

test("the character display remains a single toggle with legacy monitor state", () => {
  const calls: unknown[][] = [];
  const actions = { enable() {}, command: (...args: unknown[]) => calls.push(args), check() {}, install() {} };
  const base = { visible: true, topmost: false, characters: true, taskbar: true, startup: false, usageAlerts: true, activityAlerts: false, claudeDesktop: true, claudeLoggedIn: true, characterSet: ["orch", "gpt"] as const };
  const item = (running: boolean, characters: boolean) => {
    const state = { ...base, characters, characterSet: [...base.characterSet] };
    const menu = suiteMenu({ enabled: true, running, state }, { status: "idle", currentVersion: "1" }, actions);
    return (menu.find(i => i.label === "사용량 모니터 설정")!.submenu as any[]).find(i => i.label === "캐릭터 표시");
  };
  assert.deepEqual([item(true, true).type, item(true, true).checked, item(true, true).submenu], ["checkbox", true, undefined]);
  assert.equal(item(false, true).enabled, false);
  assert.equal(item(true, false).checked, false);
  item(true, true).click({ checked: false });
  item(true, false).click({ checked: true });
  assert.deepEqual(calls, [["characters", false], ["characters", true]]);
});
