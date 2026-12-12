import { useState } from "react";
import { Check, ChevronDown, type LucideIcon } from "lucide-react";
import { RadioGroup, Select, Switch } from "radix-ui";

interface Choices<T extends string> {
  label: string;
  value: T;
  onChange: (value: T) => void;
  options: readonly { value: T; label: string; icon?: LucideIcon; detail?: string }[];
  disabled?: boolean;
}

export function ChoiceMenu<T extends string>({
  label, value, onChange, options, disabled, placeholder, id,
}: Choices<T> & { placeholder?: string; id?: string }) {
  const [trigger, setTrigger] = useState<HTMLButtonElement | null>(null);
  return (
    <Select.Root value={value} onValueChange={next => onChange(next as T)} disabled={disabled}>
      <Select.Trigger ref={setTrigger} id={id} aria-label={label} className="choice-trigger">
        <Select.Value placeholder={placeholder} />
        <Select.Icon asChild><ChevronDown size={16} /></Select.Icon>
      </Select.Trigger>
      <Select.Portal>
        <Select.Content
          className="choice-menu"
          position="popper"
          sideOffset={5}
          collisionBoundary={trigger?.closest(".desk-panel-main") ?? undefined}
          collisionPadding={8}
        >
          <Select.Viewport>
            {options.map(({ value, label, detail, icon: Icon }) => (
              <Select.Item key={value} value={value} textValue={label} className="choice-option">
                {Icon && <Icon size={16} aria-hidden="true" />}
                <span className="choice-text">
                  <Select.ItemText>{label}</Select.ItemText>
                  {detail && <small>{detail}</small>}
                </span>
                <Select.ItemIndicator><Check size={16} /></Select.ItemIndicator>
              </Select.Item>
            ))}
          </Select.Viewport>
        </Select.Content>
      </Select.Portal>
    </Select.Root>
  );
}

export function Segments<T extends string>({
  label, options, value, disabled, onChange,
}: Choices<T>) {
  return (
    <RadioGroup.Root className="segments" aria-label={label} value={value}
      disabled={disabled} onValueChange={next => onChange(next as T)}>
      {options.map(({ value, label, icon: Icon }) => (
        <RadioGroup.Item key={value} value={value}>
          {Icon && <Icon size={16} aria-hidden="true" />}
          {label}
        </RadioGroup.Item>
      ))}
    </RadioGroup.Root>
  );
}

export function SettingSwitch({ label, checked, onChange }: {
  label: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <Switch.Root className="setting-switch" aria-label={label} checked={checked} onCheckedChange={onChange}>
      <Switch.Thumb />
    </Switch.Root>
  );
}
