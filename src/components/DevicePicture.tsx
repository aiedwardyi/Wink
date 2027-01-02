import { cn } from "@/lib/cn";
import { useI18n } from "@/lib/i18n";
import type { DeviceItem } from "./DeviceSwitcher";

type Phone = { id: string; name: string; kind: "phone" | "tablet" | "browser" };
type Device = {
  id: string;
  name: string;
  kind: "desktop" | "laptop" | Phone["kind"];
  status: "current" | "online" | "checking" | "offline" | "signed-in" | "placeholder";
};

function Screen({ kind, status }: Device) {
  const current = status === "current";
  const outline = status === "placeholder";
  const lit = status === "online" || status === "signed-in";
  const screen = current ? "fill-accent" : lit ? "fill-accent/15" : "fill-ink-secondary/5";
  return (
    <svg width="44" height="32" viewBox="0 0 44 32" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"
      className={cn("w-[68%] max-w-11 overflow-visible", !current && !lit && "opacity-65")}>
      {kind === "desktop" && <>
        <path d="M20 24h4l1 5h-6z" className="fill-ink-secondary/30" />
        <path d="M15 29.5h14" />
        <rect x="4" y="2" width="36" height="23" rx="3" className="fill-app" />
        <rect x="5.75" y="3.75" width="32.5" height="19.5" rx="1.5" stroke="none" className={screen} />
      </>}
      {kind === "laptop" && <>
        <rect x="6" y="3" width="32" height="22" rx="2.5" className="fill-app" />
        <rect x="7.75" y="4.75" width="28.5" height="18.5" rx="1" stroke="none" className={screen} />
        <path d="M6 25h32l4 3q0 1.5-3 1.5H5Q2 29.5 2 28zM19 26.5h6" className="fill-ink-secondary/15" />
      </>}
      {lit && (kind === "desktop" || kind === "laptop") && <path d="M6 21q6-8 15-6t17-7v14q0 1-1 1H7q-1 0-1-1Z" transform={kind === "laptop" ? "translate(2.75 0) scale(.875 1)" : undefined} stroke="none" className="fill-accent/30" />}
      {kind === "browser" && <>
        <rect x="5" y="4" width="34" height="24" rx="3" className={screen} />
        <path d="M5 10h34M9 7h.1M12 7h.1M15 7h.1" />
        <circle cx="22" cy="19" r="5.5" strokeWidth="1.2" />
        <path d="M16.5 19h11M22 13.5q-4 5.5 0 11q4-5.5 0-11Z" strokeWidth="1" />
      </>}
      {(kind === "phone" || kind === "tablet") && <>
        <rect x={kind === "phone" ? 14 : 10.5} y="1.5" width={kind === "phone" ? 16 : 23} height="29" rx="3.5" className={outline ? "fill-none" : screen} />
        {outline ? <path d="M19 16h6m-3-3v6" /> : <>
          <path d="M15 21q1-4 6-5t8-6v16q0 3-3 3h-8q-3 0-3-3Z" transform={kind === "tablet" ? "translate(-11 0) scale(1.5 1)" : undefined} stroke="none" className="fill-accent/30" />
          <path d="M20 4h4M20 27.5h4" />
        </>}
      </>}
      {current && <path d="m16.5 10 4.5 4-4.5 4m7 0h4" strokeWidth="2.4" stroke="var(--color-accent-ink)" />}
      {status === "online" && <circle cx="37" cy="24" r="4.25" strokeWidth="2" className="fill-success stroke-app" />}
    </svg>
  );
}

export function DevicePicture({ here, others, phones }: {
  here: Pick<DeviceItem, "name" | "laptop">;
  others: DeviceItem[];
  phones: Phone[];
}) {
  const { t } = useI18n();
  const devices: Device[] = others.slice(0, 4).map((pc) => ({
    id: "pc-" + pc.deviceId, name: pc.name, kind: pc.laptop ? "laptop" : "desktop",
    status: pc.checking ? "checking" : pc.offline ? "offline" : "online",
  }));
  for (const phone of phones.slice(0, 4 - devices.length)) devices.push({ ...phone, id: "phone-" + phone.id, status: "signed-in" });
  const extra = others.length + phones.length - devices.length;
  const empty = !devices.length;
  if (empty) devices.push({ id: "empty", name: t("settings.devices.phone"), kind: "phone", status: "placeholder" });
  devices.unshift({ id: "here", name: here.name, kind: here.laptop ? "laptop" : "desktop", status: "current" });
  const width = `min(96px, calc((100% - ${extra ? 32 : 0}px) / ${devices.length}))`;
  return (
    <div aria-hidden="true" data-device-picture="" data-active={!empty || undefined} className={cn("relative flex h-10 w-full max-w-[520px] items-center justify-center", extra && "pr-8")}>
      {devices.map((device, index) => {
        const { id, name, kind, status } = device;
        const quiet = status === "offline" || status === "checking" || status === "placeholder";
        return (
          <div key={id} data-kind={kind} data-status={status} className="absolute @container"
            style={{ width, transform: `translateX(${(index - (devices.length - 1) / 2) * 100}%)` }}>
            {index > 0 && <span key={devices[index - 1].id} data-online-link={status === "online" || undefined}
              className={cn("absolute top-[15px] overflow-hidden", kind === "phone" ? "right-[calc(50%+min(15px,24%))]" : "right-[calc(50%+min(24px,36%))]",
                devices[index - 1].kind === "phone" ? "left-[calc(min(15px,24%)-50%)]" : "left-[calc(min(24px,36%)-50%)]",
                quiet ? "border-t border-dashed border-ink-secondary/40" : "h-0.5 rounded-full bg-accent/25")} />}
            <div className={cn("flex w-full flex-col items-center gap-0.5", quiet ? "text-ink-secondary" : "text-ink")}>
              <Screen {...device} />
              <span dir="auto" className={cn("w-full overflow-x-clip text-ellipsis whitespace-nowrap px-1 text-[10.5px] leading-3 @max-[60px]:hidden", status === "current" ? "font-semibold" : "font-medium text-ink-secondary")}>{name}</span>
            </div>
          </div>
        );
      })}
      {extra > 0 && <span className="absolute right-0 text-[12px] font-medium text-ink-secondary">+{extra}</span>}
    </div>
  );
}
