import { Check, RotateCcw } from "lucide-react";
import { Icon } from "./Icon";
import { Button } from "./ui/button";
import { Checkbox } from "./ui/checkbox";
import { ToggleGroup, ToggleGroupItem } from "./ui/toggle-group";

export type WallpaperId = "ocean" | "mist" | "night" | "sunset" | "forest";

export interface DesktopPreferences {
  theme: "system" | "dark" | "light";
  wallpaper: WallpaperId;
  iconSize: "compact" | "standard" | "large";
  reduceMotion: boolean;
}

interface DesktopSettingsViewProps {
  preferences: DesktopPreferences;
  onChange: (preferences: DesktopPreferences) => void;
  onReset: () => void;
}

const WALLPAPERS: ReadonlyArray<{
  id: WallpaperId;
  label: string;
  preview: string;
}> = [
  {
    id: "ocean",
    label: "极光蓝海",
    preview:
      "radial-gradient(circle at 20% 20%, rgba(56,189,248,.65), transparent 55%), linear-gradient(145deg, #0b1629, #1d4ed8 58%, #0f172a)",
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

const THEMES = [
  { id: "system", label: "跟随系统", icon: "contrast" },
  { id: "dark", label: "深色", icon: "dark_mode" },
  { id: "light", label: "浅色", icon: "light_mode" },
] as const;

export function DesktopSettingsView({
  preferences,
  onChange,
  onReset,
}: DesktopSettingsViewProps) {
  return (
    <section className="space-y-4 p-4 pb-[max(1.5rem,env(safe-area-inset-bottom))] sm:p-6">
      <div className="flex justify-end">
        <Button
          variant="outline"
          size="sm"
          className="h-8 rounded-full px-3 text-xs"
          onClick={onReset}
        >
          <RotateCcw className="size-3.5" />
          恢复全部桌面设置
        </Button>
      </div>

      <section className="phone-section-card space-y-3 p-4" aria-label="外观主题">
        <h2 className="m-0 text-sm font-semibold">外观主题</h2>
        <ToggleGroup
          type="single"
          variant="outline"
          spacing={2}
          value={preferences.theme}
          onValueChange={(value) => {
            if (value)
              onChange({
                ...preferences,
                theme: value as DesktopPreferences["theme"],
              });
          }}
          className="grid w-full grid-cols-3"
          aria-label="外观主题"
        >
          {THEMES.map((theme) => (
            <ToggleGroupItem
              key={theme.id}
              value={theme.id}
              className="h-11 gap-2 rounded-xl px-2 text-xs"
            >
              <Icon name={theme.icon} className="text-base" />
              {theme.label}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
      </section>

      <section className="phone-section-card space-y-3 p-4" aria-label="桌面壁纸">
        <h2 className="m-0 text-sm font-semibold">桌面壁纸</h2>
        <ToggleGroup
          type="single"
          value={preferences.wallpaper}
          onValueChange={(value) => {
            if (value)
              onChange({ ...preferences, wallpaper: value as WallpaperId });
          }}
          aria-label="桌面壁纸"
          className="grid w-full grid-cols-2 gap-2.5 sm:grid-cols-3"
        >
          {WALLPAPERS.map((wallpaper) => {
            const active = preferences.wallpaper === wallpaper.id;
            return (
              <ToggleGroupItem
                key={wallpaper.id}
                value={wallpaper.id}
                className="phone-wallpaper-card h-auto flex-col p-2 hover:bg-transparent data-[state=on]:bg-transparent"
              >
                <span
                  className="phone-wallpaper-thumb"
                  style={{ background: wallpaper.preview }}
                >
                  <span className="font-mono text-[10px] font-semibold text-white/90">
                    12:00
                  </span>
                  <span className="h-1.5 w-10 rounded-full bg-white/35 backdrop-blur-sm" />
                  {active ? (
                    <span className="absolute top-1.5 right-1.5 grid size-5 place-items-center rounded-full bg-white text-slate-900 shadow">
                      <Check className="size-3" strokeWidth={3} />
                    </span>
                  ) : null}
                </span>
                <span className="text-xs font-medium">{wallpaper.label}</span>
              </ToggleGroupItem>
            );
          })}
        </ToggleGroup>
      </section>

      <section className="phone-section-card space-y-3 p-4" aria-label="桌面图标">
        <h2 className="m-0 text-sm font-semibold">桌面图标尺寸</h2>
        <ToggleGroup
          type="single"
          variant="outline"
          spacing={2}
          value={preferences.iconSize}
          onValueChange={(value) => {
            if (value)
              onChange({
                ...preferences,
                iconSize: value as DesktopPreferences["iconSize"],
              });
          }}
          className="grid w-full grid-cols-3"
          aria-label="桌面图标"
        >
          {(["compact", "standard", "large"] as const).map((size) => (
            <ToggleGroupItem
              key={size}
              value={size}
              className="h-10 rounded-xl text-xs"
            >
              {{ compact: "紧凑", standard: "标准", large: "大图标" }[size]}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
      </section>

      <label className="phone-section-card flex min-h-14 cursor-pointer items-center justify-between gap-4 p-4">
        <span className="grid gap-0.5">
          <strong className="text-sm font-semibold">减少动画</strong>
          <span className="text-xs text-muted-foreground">
            关闭窗口、浮层与图标过渡动效。
          </span>
        </span>
        <Checkbox
          checked={preferences.reduceMotion}
          onCheckedChange={(checked) =>
            onChange({ ...preferences, reduceMotion: checked === true })
          }
        />
      </label>
    </section>
  );
}
