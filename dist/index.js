import { Component } from "@prismshadow/penguin-core";

const dec = Component({
  contributes: {
    "PluginLibraryModule.cards": [
      {
        id: "penguin-go-dashboard.card",
        title: "Penguin Go Balance & Check-in",
        titleZh: "Penguin Go 额度与每日签到",
        description:
          "Real-time monitoring of Penguin Go General Balance, Google Dedicated Balance, and Today's Consumed Quota, with one-click Daily Check-in.",
        descriptionZh:
          "实时显示 Penguin Go 通用余额、Google 专用余额与今日消耗额度，支持内置浏览器一键同步登录态与每日签到。",
        shortDescription: "Real-time Penguin Go balances, today's quota usage & daily check-in.",
        shortDescriptionZh: "实时监控 Penguin Go 通用余额、Google 专用余额、今日消耗与每日签到。",
        category: "office-productivity",
        icon: "icon.svg",
        preinstall: true,
      },
    ],
    "PluginLibraryModule.workbenches": [
      {
        id: "penguin-go-dashboard.workbench.penguin-go",
        name: "penguin-go",
        path: "workbenches/penguin-go",
      },
    ],
  },
});

export class PenguinGoDashboardPlugin {}
dec(PenguinGoDashboardPlugin, {
  kind: "class",
  name: "PenguinGoDashboardPlugin",
  addInitializer() {},
});

export default {
  modules: [PenguinGoDashboardPlugin],
};
