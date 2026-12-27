package com.webadb.phone;

import android.accessibilityservice.AccessibilityService;
import android.accessibilityservice.AccessibilityServiceInfo;
import android.app.UiAutomation;
import android.app.UiAutomationConnection;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.os.HandlerThread;
import android.os.ParcelFileDescriptor;
import android.provider.Settings;
import android.view.accessibility.AccessibilityNodeInfo;
import java.io.FileInputStream;
import java.util.Arrays;
import java.util.HashSet;
import java.util.Locale;
import java.util.Set;
import java.util.function.BooleanSupplier;
import java.util.regex.Pattern;

/**
 * Guarded BeeSIM / STK UI profile switcher running inside PhoneBridge (app_process / shell uid).
 * Connects UiAutomation on-demand and disconnects immediately in finally so it never conflicts
 * with other accessibility/UiAutomation consumers while idle.
 */
final class StkProfileSwitcher {
    private static final Set<String> ALLOWED_PACKAGES = new HashSet<>(Arrays.asList(
        "com.android.stk",
        "com.android.phone",
        "com.android.settings"
    ));

    private static final String[] DANGEROUS_ZH_KEYWORDS = {
        "删除", "移除", "卸载", "下载", "添加", "新增", "重置", "格式化", "覆盖", "清空",
        "恢复出厂", "编辑", "重命名", "修改", "锁定", "关闭disable"
    };

    private static final Pattern DANGEROUS_EN_PATTERN = Pattern.compile(
        "\\b(?:pin|puk|delete|remove|erase|download|add|install|reset|format|overwrite|clear|wipe|edit|rename|lock|disable)\\b",
        Pattern.CASE_INSENSITIVE
    );

    private static final String[] UNRELATED_DIALOG_KEYWORDS = {
        "失败", "错误", "异常", "无法", "超时", "网络", "更新", "权限",
        "error", "failed", "failure", "timeout", "unable", "update", "permission"
    };

    private static final String[] STK_ENTRY_LABELS = {
        "USIM卡应用", "USIM 卡应用", "SIM卡应用", "SIM 卡应用", "SIM Toolkit", "SIM工具包", "卡应用"
    };

    private static final String[] ESIM_MANAGE_LABELS = {
        "eSIM Manage管理", "eSIM Manage", "Profile", "Profiles", "配置文件"
    };

    private static final String[] ESIM_LIST_LABELS = {
        "eSIM列表", "eSIM List", "Profile List", "卡列表"
    };

    private static final String[] ENABLE_ACTION_LABELS = {
        "启用Enable", "启用", "Enable"
    };

    private static final String[] REFRESH_ACTION_LABELS = {
        "Refresh刷新", "Refresh", "刷新"
    };

    static boolean containsDangerousKeyword(String text) {
        if (text == null || text.trim().isEmpty()) return false;
        String lower = text.toLowerCase(Locale.ROOT);
        for (String kw : DANGEROUS_ZH_KEYWORDS) {
            if (lower.contains(kw)) return true;
        }
        return DANGEROUS_EN_PATTERN.matcher(lower).find();
    }

    static boolean isRelatedSwitchConfirmation(String dialogText) {
        if (dialogText == null || dialogText.trim().isEmpty()) return false;
        if (containsDangerousKeyword(dialogText)) return false;
        String lower = dialogText.toLowerCase(Locale.ROOT);
        for (String kw : UNRELATED_DIALOG_KEYWORDS) {
            if (lower.contains(kw)) return false;
        }
        // Only match explicit BeeSIM enable-completion dialog ("启用Enable" + "Option Done!")
        return lower.contains("option done") && (lower.contains("enable") || lower.contains("启用"));
    }

    static String switchProfile(
        PhonePlatform platform,
        String targetLabel,
        String expectedIccid,
        int slot,
        int currentSlotSubId,
        long deadlineMs,
        BooleanSupplier isCallIdle
    ) throws Exception {
        String cleanTarget = (targetLabel != null && !targetLabel.trim().isEmpty())
            ? targetLabel.trim()
            : (expectedIccid != null ? expectedIccid.trim() : "");
        if (cleanTarget.isEmpty()) {
            throw new IllegalArgumentException("缺少目标 STK 菜单项名称或 ICCID");
        }
        if (containsDangerousKeyword(cleanTarget)) {
            throw new IllegalArgumentException("目标名称命中危险操作黑名单，已拒绝执行");
        }
        if (platform.isDeviceLocked()) {
            throw new IllegalStateException("设备已设置密码锁屏，无法执行受保护 STK 界面切卡，请先解锁屏幕或关闭锁屏密码");
        }

        boolean wasInteractive = platform.isScreenInteractive();
        HandlerThread uiaThread = new HandlerThread("webadb-stk-uia");
        uiaThread.start();
        UiAutomation uia = null;
        try {
            @SuppressWarnings("deprecation") // Keep callbacks on the dedicated STK thread.
            UiAutomation client = new UiAutomation(uiaThread.getLooper(), new UiAutomationConnection());
            uia = client;
            uia.connectWithTimeout(UiAutomation.FLAG_DONT_SUPPRESS_ACCESSIBILITY_SERVICES, 3000);
            AccessibilityServiceInfo info = uia.getServiceInfo();
            if (info != null) {
                info.flags |= AccessibilityServiceInfo.FLAG_RETRIEVE_INTERACTIVE_WINDOWS
                    | AccessibilityServiceInfo.FLAG_INCLUDE_NOT_IMPORTANT_VIEWS;
                uia.setServiceInfo(info);
            }
            Thread.sleep(250);

            if (!wasInteractive || platform.isKeyguardShowing()) {
                runShell(uia, "input keyevent KEYCODE_WAKEUP");
                Thread.sleep(500);
                runShell(uia, "wm dismiss-keyguard");
                Thread.sleep(600);
            }

            launchSimInfoActivity(platform.context, slot, currentSlotSubId);
            Thread.sleep(1500);

            boolean targetSelected = false;
            boolean enableClicked = false;
            boolean enabledTriggered = false;
            boolean refreshTriggered = false;
            String lastScreen = "none";

            for (int step = 0; step < 30; step++) {
                if (System.currentTimeMillis() >= deadlineMs) {
                    throw new IllegalStateException("受保护 STK 界面导航超时（停留在：" + lastScreen + "），已安全中止");
                }
                if (platform.isDeviceLocked()) {
                    throw new IllegalStateException("切卡过程中设备锁屏，已中止操作");
                }
                if (isCallIdle != null && !isCallIdle.getAsBoolean()) {
                    throw new IllegalStateException("切卡过程中检测到通话活动，已安全中止");
                }
                AccessibilityNodeInfo root = uia.getRootInActiveWindow();
                if (root == null) {
                    lastScreen = "null-root";
                    Thread.sleep(500);
                    continue;
                }
                try {
                    String pkg = root.getPackageName() != null ? root.getPackageName().toString() : "";
                    StringBuilder snapBuf = new StringBuilder();
                    collectSubtreeText(root, snapBuf);
                    String allText = snapBuf.toString();
                    String compactText = allText.trim().replaceAll("\\s+", " ");
                    lastScreen = pkg + ":" + (compactText.length() > 80 ? compactText.substring(0, 80) : compactText);

                    if (!ALLOWED_PACKAGES.contains(pkg)) {
                        if (enabledTriggered) {
                            return "已启用目标 eSIM 且 STK 会话已结束，交由卡槽核实目标 ICCID（目标：" + expectedIccid + "）";
                        }
                        if (step < 3) {
                            launchSimInfoActivity(platform.context, slot, currentSlotSubId);
                            Thread.sleep(1200);
                            continue;
                        }
                        throw new IllegalStateException("前台窗口非受允许的 SIM/STK 界面（当前：" + lastScreen + "），已安全中止");
                    }

                    if ("com.android.stk".equals(pkg)) {
                        if (containsDangerousKeyword(allText)) {
                            throw new IllegalStateException("检测到危险 STK 界面/弹窗（" + lastScreen + "），已安全中止");
                        }
                        if (allText.toLowerCase(Locale.ROOT).contains("failed")) {
                            throw new IllegalStateException("BeeSIM STK 返回失败（failed），已安全中止");
                        }

                        if (targetSelected && enableClicked && isRelatedSwitchConfirmation(allText)) {
                            AccessibilityNodeInfo okBtn = findAnyExactSafeNode(root, new String[]{"确定", "确认", "OK"});
                            if (okBtn != null && clickSafe(okBtn)) {
                                enabledTriggered = true;
                                enableClicked = false;
                                Thread.sleep(1200);
                                continue;
                            }
                        }

                        AccessibilityNodeInfo manageNode = findAnyExactSafeNode(root, ESIM_MANAGE_LABELS);
                        AccessibilityNodeInfo refreshNode = findAnyExactSafeNode(root, REFRESH_ACTION_LABELS);
                        if (manageNode != null || refreshNode != null) {
                            if (enabledTriggered) {
                                if (refreshNode != null && clickSafe(refreshNode)) {
                                    refreshTriggered = true;
                                    Thread.sleep(1000);
                                    return "已通过受保护 BeeSIM STK 完成启用并触发 Refresh刷新（目标：" + expectedIccid + "）";
                                }
                                throw new IllegalStateException("已完成启用但未找到 Refresh刷新 入口");
                            }
                            if (manageNode != null && clickSafe(manageNode)) {
                                Thread.sleep(1200);
                                continue;
                            }
                        }

                        if (enabledTriggered) {
                            AccessibilityNodeInfo backBtn = findAnyClickableSafeNode(root, new String[]{"返回", "Back", "Navigate up"});
                            if (backBtn != null && clickSafe(backBtn)) {
                                Thread.sleep(1000);
                                continue;
                            }
                            uia.performGlobalAction(AccessibilityService.GLOBAL_ACTION_BACK);
                            Thread.sleep(1000);
                            continue;
                        }

                        AccessibilityNodeInfo listNode = findAnyExactSafeNode(root, ESIM_LIST_LABELS);
                        if (listNode != null && clickSafe(listNode)) {
                            Thread.sleep(1200);
                            continue;
                        }

                        AccessibilityNodeInfo enableNode = findAnyClickableSafeNode(root, ENABLE_ACTION_LABELS);
                        if (enableNode != null) {
                            if (!targetSelected) {
                                AccessibilityNodeInfo endSession = findAnyClickableSafeNode(root, new String[]{"结束会话", "End session", "返回"});
                                if (endSession != null && clickSafe(endSession)) {
                                    Thread.sleep(1000);
                                    continue;
                                }
                                uia.performGlobalAction(AccessibilityService.GLOBAL_ACTION_BACK);
                                Thread.sleep(1000);
                                continue;
                            }
                            if (!enableClicked) {
                                if (clickSafe(enableNode)) {
                                    enableClicked = true;
                                    Thread.sleep(1800);
                                    continue;
                                }
                            } else {
                                Thread.sleep(900);
                                continue;
                            }
                        }

                        if (enableClicked) {
                            Thread.sleep(900);
                            continue;
                        }

                        AccessibilityNodeInfo alreadyActive = findExactSafeNode(root, ">" + expectedIccid);
                        if (alreadyActive != null) {
                            enabledTriggered = true;
                            uia.performGlobalAction(AccessibilityService.GLOBAL_ACTION_BACK);
                            Thread.sleep(1000);
                            continue;
                        }
                        AccessibilityNodeInfo targetNode = findExactSafeNode(root, expectedIccid);
                        if (targetNode == null && !cleanTarget.equals(expectedIccid)) {
                            targetNode = findExactSafeNode(root, cleanTarget);
                        }
                        if (targetNode != null) {
                            if (!clickSafe(targetNode)) {
                                throw new IllegalStateException("找到目标项「" + expectedIccid + "」但无法安全点击");
                            }
                            targetSelected = true;
                            Thread.sleep(1200);
                            continue;
                        }

                        if (allText.contains("eSIMs") && scrollForward(root)) {
                            Thread.sleep(800);
                            continue;
                        }

                        if (containsDangerousKeyword(allText)) {
                            throw new IllegalStateException("检测到危险 STK 界面/弹窗（" + lastScreen + "），已安全中止");
                        }

                        throw new IllegalStateException("在 USIM 卡应用中遇到未识别界面或未找到目标项「" + expectedIccid + "」（" + lastScreen + "），已安全中止");
                    }

                    AccessibilityNodeInfo stkEntry = findAnyExactSafeNode(root, STK_ENTRY_LABELS);
                    if (stkEntry != null) {
                        if (!stkEntry.isEnabled()) {
                            Thread.sleep(1000);
                            continue;
                        }
                        if (clickSafe(stkEntry)) {
                            Thread.sleep(1500);
                            continue;
                        }
                    }

                    String slotText = slot == 1 ? "卡 2" : "卡 1";
                    String slotAlt = slot == 1 ? "SIM 2" : "SIM 1";
                    AccessibilityNodeInfo slotNode = findAnyExactSafeNode(root, new String[]{slotText, slotAlt, "卡" + (slot + 1)});
                    if (slotNode != null && clickSafe(slotNode)) {
                        Thread.sleep(1200);
                        continue;
                    }
                } finally {
                    recycleLegacyNode(root);
                }
                Thread.sleep(800);
            }
            if (refreshTriggered) {
                return "已通过受保护 BeeSIM STK 完成切卡与刷新";
            }
            throw new IllegalStateException("未能完成 BeeSIM STK 切卡导航（目标：" + expectedIccid + "，停留在：" + lastScreen + "），已安全中止");
        } finally {
            if (uia != null) {
                try { runShell(uia, "input keyevent KEYCODE_HOME"); } catch (Throwable ignored) {}
                if (!wasInteractive) {
                    try {
                        Thread.sleep(300);
                        runShell(uia, "input keyevent KEYCODE_SLEEP");
                    } catch (Throwable ignored) {}
                }
                try { uia.disconnect(); } catch (Throwable ignored) {}
            }
            uiaThread.quitSafely();
        }
    }

    private static void runShell(UiAutomation uia, String cmd) {
        try (ParcelFileDescriptor pfd = uia.executeShellCommand(cmd)) {
            if (pfd != null) {
                try (FileInputStream in = new FileInputStream(pfd.getFileDescriptor())) {
                    byte[] buf = new byte[256];
                    while (in.read(buf) > 0) {
                        // drain
                    }
                }
            }
        } catch (Throwable ignored) {}
    }

    @SuppressWarnings("deprecation")
    private static void recycleLegacyNode(AccessibilityNodeInfo node) {
        if (android.os.Build.VERSION.SDK_INT < 33) node.recycle();
    }

    private static void launchSimInfoActivity(Context ctx, int slot, int subId) {
        try {
            Intent direct = new Intent();
            direct.setComponent(new ComponentName("com.android.phone", "com.android.phone.settings.MultiSimInfoEditorActivity"));
            direct.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TASK);
            if (subId > 0) {
                direct.putExtra("android.provider.extra.SUB_ID", subId);
                direct.putExtra("android.telephony.extra.SUBSCRIPTION_INDEX", subId);
            }
            direct.putExtra("slot_id", slot);
            direct.putExtra("sim_slot_id", slot);
            ctx.startActivity(direct);
            return;
        } catch (Exception ignored) {}

        Intent official = new Intent(Settings.ACTION_NETWORK_OPERATOR_SETTINGS);
        official.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        if (subId > 0) {
            official.putExtra("android.provider.extra.SUB_ID", subId);
        }
        ctx.startActivity(official);
    }

    private static boolean scrollForward(AccessibilityNodeInfo node) {
        if (node == null) return false;
        if (node.isScrollable() && node.performAction(AccessibilityNodeInfo.ACTION_SCROLL_FORWARD)) {
            return true;
        }
        for (int i = 0; i < node.getChildCount(); i++) {
            if (scrollForward(node.getChild(i))) return true;
        }
        return false;
    }

    private static void collectSubtreeText(AccessibilityNodeInfo node, StringBuilder out) {
        if (node == null) return;
        if (node.getText() != null) out.append(' ').append(node.getText());
        if (node.getContentDescription() != null) out.append(' ').append(node.getContentDescription());
        for (int i = 0; i < node.getChildCount(); i++) {
            collectSubtreeText(node.getChild(i), out);
        }
    }

    private static AccessibilityNodeInfo findAnyExactSafeNode(AccessibilityNodeInfo root, String[] candidates) {
        for (String c : candidates) {
            AccessibilityNodeInfo found = findExactSafeNode(root, c);
            if (found != null) return found;
        }
        return null;
    }

    private static AccessibilityNodeInfo findAnyClickableSafeNode(AccessibilityNodeInfo root, String[] candidates) {
        for (String c : candidates) {
            AccessibilityNodeInfo found = findClickableExactSafeNode(root, c);
            if (found != null) return found;
        }
        return null;
    }

    private static AccessibilityNodeInfo findClickableExactSafeNode(AccessibilityNodeInfo node, String target) {
        if (node == null) return null;
        String text = node.getText() != null ? node.getText().toString().trim() : "";
        String desc = node.getContentDescription() != null ? node.getContentDescription().toString().trim() : "";
        if ((text.equalsIgnoreCase(target) || desc.equalsIgnoreCase(target))
            && !containsDangerousKeyword(text) && !containsDangerousKeyword(desc)
            && hasClickableAncestor(node)) {
            return node;
        }
        for (int i = 0; i < node.getChildCount(); i++) {
            AccessibilityNodeInfo found = findClickableExactSafeNode(node.getChild(i), target);
            if (found != null) return found;
        }
        return null;
    }

    private static boolean hasClickableAncestor(AccessibilityNodeInfo node) {
        AccessibilityNodeInfo cur = node;
        for (int depth = 0; depth < 6 && cur != null; depth++) {
            if (cur.isClickable() && cur.isEnabled()) return true;
            cur = cur.getParent();
        }
        return false;
    }

    private static AccessibilityNodeInfo findExactSafeNode(AccessibilityNodeInfo node, String target) {
        if (node == null) return null;
        String text = node.getText() != null ? node.getText().toString().trim() : "";
        String desc = node.getContentDescription() != null ? node.getContentDescription().toString().trim() : "";
        if ((text.equalsIgnoreCase(target) || desc.equalsIgnoreCase(target))
            && !containsDangerousKeyword(text) && !containsDangerousKeyword(desc)) {
            return node;
        }
        for (int i = 0; i < node.getChildCount(); i++) {
            AccessibilityNodeInfo found = findExactSafeNode(node.getChild(i), target);
            if (found != null) return found;
        }
        return null;
    }

    private static boolean clickSafe(AccessibilityNodeInfo node) {
        AccessibilityNodeInfo cur = node;
        for (int depth = 0; depth < 6 && cur != null; depth++) {
            String t = cur.getText() != null ? cur.getText().toString() : "";
            String d = cur.getContentDescription() != null ? cur.getContentDescription().toString() : "";
            if (containsDangerousKeyword(t) || containsDangerousKeyword(d)) return false;
            if (cur.isClickable() && cur.isEnabled()) {
                return cur.performAction(AccessibilityNodeInfo.ACTION_CLICK);
            }
            cur = cur.getParent();
        }
        return false;
    }
}
