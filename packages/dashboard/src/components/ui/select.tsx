/**
 * shadcn/ui-style Select built on @radix-ui/react-select, styled with Holdco's zyzz design tokens.
 */
import * as SelectPrimitive from "@radix-ui/react-select"
import type { ComponentPropsWithoutRef, ReactNode } from "react"
import { style, vars } from "../../../zyzz.config.ts"

const st = {
  trigger: style({
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: "8px !custom",
    width: "100% !custom",
    minWidth: "0 !custom",
    height: "34px !custom",
    padding: "0 10px !custom",
    borderRadius: "md",
    border: `1px solid ${vars.color.lineStrong} !custom`,
    backgroundColor: "bg",
    color: "ink",
    fontFamily: "ui",
    fontSize: "sm",
    lineHeight: 1.2,
    cursor: "pointer",
    outline: "none",
    boxSizing: "border-box",
    ":hover": { borderColor: "kernel" },
    ":focus-visible": { borderColor: "kernel", boxShadow: `0 0 0 2px ${vars.color.kernelSoft}` },
  }),
  triggerText: style({
    display: "flex",
    alignItems: "center",
    gap: "6px !custom",
    minWidth: "0 !custom",
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  }),
  chevron: style({
    width: "14px !custom",
    height: "14px !custom",
    color: "muted",
    flex: "none",
  }),
  content: style({
    position: "relative",
    zIndex: 100,
    minWidth: "240px !custom",
    maxWidth: "320px !custom",
    maxHeight: "380px !custom",
    overflow: "hidden",
    borderRadius: "lg",
    border: `1px solid ${vars.color.lineStrong} !custom`,
    backgroundColor: "surface",
    color: "ink",
    boxShadow: "0 14px 36px rgba(0, 0, 0, 0.38)",
    fontFamily: "ui",
  }),
  viewport: style({
    padding: "5px !custom",
    maxHeight: "348px !custom",
    overflowY: "auto",
  }),
  scrollBtn: style({
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    height: "22px !custom",
    backgroundColor: "surface",
    color: "muted",
    cursor: "default",
  }),
  label: style({
    padding: "7px 10px 4px 26px !custom",
    fontSize: "12px !custom",
    fontWeight: 700,
    letterSpacing: "0.01em",
    color: "ink",
    userSelect: "none",
  }),
  separator: style({
    height: "1px !custom",
    margin: "5px -5px !custom",
    backgroundColor: "line",
  }),
  item: style({
    position: "relative",
    display: "flex",
    alignItems: "center",
    gap: "6px !custom",
    width: "100% !custom",
    padding: "6px 10px 6px 26px !custom",
    borderRadius: "sm",
    fontSize: "12.5px !custom",
    fontFamily: "mono",
    color: "ink",
    cursor: "pointer",
    outline: "none",
    userSelect: "none",
    boxSizing: "border-box",
    ":hover": { backgroundColor: "kernelSoft", color: "ink" },
    ":focus": { backgroundColor: "kernelSoft", color: "ink" },
  }),
  indicator: style({
    position: "absolute",
    left: "8px !custom",
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    width: "14px !custom",
    height: "14px !custom",
    color: "kernel",
  }),
}

const ChevronDown = () => (
  <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" {...st.chevron()}>
    <path d="M4 6l4 4 4-4" />
  </svg>
)

const ChevronUp = () => (
  <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" {...st.chevron()}>
    <path d="M4 10l4-4 4 4" />
  </svg>
)

const CheckIcon = () => (
  <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ width: 13, height: 13 }}>
    <path d="M3.5 8.5L6.5 11.5L12.5 4.5" />
  </svg>
)

export const Select = SelectPrimitive.Root
export const SelectGroup = SelectPrimitive.Group
export const SelectValue = SelectPrimitive.Value

export const SelectTrigger = ({ children, ...props }: ComponentPropsWithoutRef<typeof SelectPrimitive.Trigger> & { children?: ReactNode }) => (
  <SelectPrimitive.Trigger {...props} {...st.trigger()}>
    <span {...st.triggerText()}>{children}</span>
    <SelectPrimitive.Icon asChild>
      <ChevronDown />
    </SelectPrimitive.Icon>
  </SelectPrimitive.Trigger>
)

export const SelectContent = ({ children, ...props }: ComponentPropsWithoutRef<typeof SelectPrimitive.Content>) => (
  <SelectPrimitive.Portal>
    <SelectPrimitive.Content position="popper" sideOffset={5} align="start" {...props} {...st.content()}>
      <SelectPrimitive.ScrollUpButton {...st.scrollBtn()}>
        <ChevronUp />
      </SelectPrimitive.ScrollUpButton>
      <SelectPrimitive.Viewport {...st.viewport()}>{children}</SelectPrimitive.Viewport>
      <SelectPrimitive.ScrollDownButton {...st.scrollBtn()}>
        <ChevronDown />
      </SelectPrimitive.ScrollDownButton>
    </SelectPrimitive.Content>
  </SelectPrimitive.Portal>
)

export const SelectLabel = ({ children, ...props }: ComponentPropsWithoutRef<typeof SelectPrimitive.Label>) => (
  <SelectPrimitive.Label {...props} {...st.label()}>
    {children}
  </SelectPrimitive.Label>
)

export const SelectSeparator = (props: ComponentPropsWithoutRef<typeof SelectPrimitive.Separator>) => (
  <SelectPrimitive.Separator {...props} {...st.separator()} />
)

export const SelectItem = ({ children, disabled, ...props }: ComponentPropsWithoutRef<typeof SelectPrimitive.Item>) => (
  <SelectPrimitive.Item
    {...props}
    disabled={disabled}
    className={`${st.item().className} holdco-select-item`}
    style={disabled ? { opacity: 0.45, pointerEvents: "none" } : undefined}
  >
    <span {...st.indicator()}>
      <SelectPrimitive.ItemIndicator>
        <CheckIcon />
      </SelectPrimitive.ItemIndicator>
    </span>
    <SelectPrimitive.ItemText>{children}</SelectPrimitive.ItemText>
  </SelectPrimitive.Item>
)
