import { Card } from "./ui/card";
import {
  AppWindow,
  Contrast,
  Layers,
  Grid2X2,
  Wallpaper,
  Check,
  ChevronRight,
  MonitorSmartphone,
  Monitor,
  Moon,
  RotateCcw,
  Sun,
} from "lucide-react";
import { RadioGroup } from "radix-ui";
import { Segments, SettingSwitch } from "./ui/choice";

export type WallpaperId = "tide" | "ocean" | "mist" | "night" | "sunset" | "forest";

export interface DesktopPreferences {
  skin: "liquid" | "one-half";
  theme: "system" | "dark" | "light";
  wallpaper: WallpaperId;
  iconSize: "compact" | "standard" | "large";
  reduceMotion: boolean;
  shortcuts: { key: string; position: number }[];
}

interface DesktopSettingsViewProps {
  preferences: DesktopPreferences;
  resolvedTheme: "dark" | "light";
  onChange: (preferences: DesktopPreferences) => void;
  onReset: () => void;
  onConnect: () => void;
  deviceName?: string;
}

const WALLPAPERS: ReadonlyArray<{
  id: WallpaperId;
  label: string;
  preview: string;
}> = [
  {
    id: "tide",
    label: "潮汐",
    preview: "url(/tide.svg) center / cover",
  },
  {
    id: "ocean",
    label: "湖光山色",
    preview:
      "radial-gradient(circle at 73% 44%, #fff7d4 7%, transparent 8%), linear-gradient(160deg, transparent 55%, #416879 56% 63%, transparent 64%), linear-gradient(#83c4de, #ffe8c9 55%, #78b4bd 56%, #123e52)",
  },
  {
    id: "mist",
    label: "晨雾玉瓷",
    preview:
      "radial-gradient(circle at 25% 20%, rgba(226,232,240,.55), transparent 55%), linear-gradient(145deg, #475569, #334155 55%, #1e293b)",
  },
  {
    id: "night",
    label: "深邃星夜",
    preview:
      "radial-gradient(circle at 75% 20%, rgba(129,140,248,.55), transparent 55%), linear-gradient(145deg, #1e1b4b, #0f172a 58%, #05070e)",
  },
  {
    id: "sunset",
    label: "落日琥珀",
    preview:
      "radial-gradient(circle at 22% 20%, rgba(251,146,60,.75), transparent 55%), linear-gradient(145deg, #9a3412, #be185d 56%, #1f1630)",
  },
  {
    id: "forest",
    label: "森野翠影",
    preview:
      "radial-gradient(circle at 22% 20%, rgba(52,211,153,.65), transparent 55%), linear-gradient(145deg, #065f46, #0f766e 56%, #071214)",
  },
];

export function DesktopSettingsView({
  preferences,
  resolvedTheme,
  onChange,
  onReset,
  onConnect,
  deviceName,
}: DesktopSettingsViewProps) {
  return (
    <section className="desk-settings">
      <button className="settings-device" onClick={onConnect} type="button">
        <span className="settings-symbol">
          <MonitorSmartphone />
        </span>
        <span className="min-w-0 flex-1 text-left">
          <strong className="block truncate text-[15px]">
            {deviceName || "连接 Android 设备"}
          </strong>
          <span className="text-xs text-muted-foreground">设备连接与网络</span>
        </span>
        <ChevronRight size={18} />
      </button>
      <h2>个性化</h2>
      <Card className="settings-group">
        <div className="settings-row">
          <h3>
            <Layers />
            桌面风格
          </h3>
          <Segments<DesktopPreferences["skin"]>
            label="桌面风格"
            value={preferences.skin}
            onChange={(skin) => onChange({ ...preferences, skin })}
            options={[
              { value: "liquid", label: "Liquid" },
              { value: "one-half", label: "One Half" },
            ]}
          />
        </div>
        <div className="settings-row">
          <h3>
            <Contrast />
            外观主题
            <span>{resolvedTheme === "dark" ? "深色" : "浅色"}</span>
          </h3>
          <Segments<DesktopPreferences["theme"]>
            label="外观主题"
            value={preferences.theme}
            onChange={(theme) => onChange({ ...preferences, theme })}
            options={[
              { value: "system", label: "自动", icon: Monitor },
              { value: "light", label: "浅色", icon: Sun },
              { value: "dark", label: "深色", icon: Moon },
            ]}
          />
        </div>
        <div className="settings-row">
          <h3>
            <Wallpaper />
            桌面壁纸{" "}
            <span>
              {
                WALLPAPERS.find((item) => item.id === preferences.wallpaper)
                  ?.label
              }
            </span>
          </h3>
          <RadioGroup.Root
            value={preferences.wallpaper}
            onValueChange={(value) =>
              onChange({ ...preferences, wallpaper: value as WallpaperId })
            }
            aria-label="桌面壁纸"
            className="wallpaper-choices"
          >
            {WALLPAPERS.map((wallpaper) => {
              const active = preferences.wallpaper === wallpaper.id;
              return (
                <RadioGroup.Item
                  key={wallpaper.id}
                  value={wallpaper.id}
                  title={wallpaper.label}
                  aria-label={wallpaper.label}
                  className="phone-wallpaper-card"
                >
                  <span
                    className="phone-wallpaper-thumb"
                    style={{ background: wallpaper.preview }}
                  >
                    <span aria-hidden="true">12:00</span>
                    {active && (
                      <Check size={20} strokeWidth={3} aria-hidden="true" />
                    )}
                  </span>
                </RadioGroup.Item>
              );
            })}
          </RadioGroup.Root>
        </div>
        <div className="settings-row">
          <h3>
            <Grid2X2 />
            桌面图标尺寸
          </h3>
          <Segments<DesktopPreferences["iconSize"]>
            label="桌面图标尺寸"
            value={preferences.iconSize}
            onChange={(iconSize) => onChange({ ...preferences, iconSize })}
            options={[
              { value: "compact", label: "紧凑" },
              { value: "standard", label: "标准" },
              { value: "large", label: "大图标" },
            ]}
          />
        </div>
      </Card>
      <h2>系统</h2>
      <Card className="settings-group">
        <label className="settings-action">
          <AppWindow aria-hidden="true" />
          <span className="grid gap-1">
            <strong>减少动画</strong>
            <span className="text-xs text-muted-foreground">
              简化窗口、菜单和图标的过渡效果
            </span>
          </span>
          <SettingSwitch
            label="减少动画"
            checked={preferences.reduceMotion}
            onChange={(reduceMotion) =>
              onChange({ ...preferences, reduceMotion })
            }
          />
        </label>
        <button type="button" className="settings-action" onClick={onReset}>
          <RotateCcw aria-hidden="true" />
          恢复默认设置
        </button>
      </Card>
    </section>
  );
}
