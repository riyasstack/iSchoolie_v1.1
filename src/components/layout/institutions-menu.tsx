"use client";
/** "Institutions" in the top bar: a panel introducing the institution side of iSchoolie. */
import Link from "next/link";
import { useState } from "react";
import { Popover } from "radix-ui";
import { BadgeCheck, BookOpenCheck, Building2, ChevronDown, GraduationCap, LifeBuoy, School, Search, type LucideIcon } from "lucide-react";

const ITEMS: { href: string; icon: LucideIcon; title: string; text: string }[] = [
  { href: "/institutions", icon: Search, title: "Discover institutions", text: "Search verified schools, colleges and other organizations." },
  { href: "/for-schools", icon: School, title: "For schools", text: "An official home for classes, teachers and families." },
  { href: "/for-colleges", icon: GraduationCap, title: "For colleges and universities", text: "Departments, programs and faculty, connected." },
  { href: "/for-institutions", icon: BookOpenCheck, title: "For coaching and training", text: "Help learners find your programs." },
  { href: "/institutions/verification", icon: BadgeCheck, title: "Institution verification", text: "How we check who an institution is." },
  { href: "/institutions/verification#support", icon: LifeBuoy, title: "Institution support", text: "Applications, ownership and help." },
];

export function InstitutionsMenu() {
  const [open, setOpen] = useState(false);
  const close = () => setOpen(false);
  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger className="hidden min-h-[40px] shrink-0 items-center gap-1 rounded-xl px-3 font-semibold text-fg2 hover:bg-hover-strong hover:text-fg data-[state=open]:bg-hover-strong data-[state=open]:text-fg md:flex">
        Institutions <ChevronDown size={15} aria-hidden="true" />
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content align="start" sideOffset={10} collisionPadding={16} aria-label="Institutions" className="menu-pop z-[70] w-[min(640px,calc(100vw-32px))] rounded-2xl border border-line bg-elevated p-2 outline-none" style={{ boxShadow: "var(--shadow)" }}>
          <ul className="grid grid-cols-2 gap-1">
            {ITEMS.map((it) => (
              <li key={it.href}>
                <Link href={it.href} onClick={close} className="flex h-full gap-3 rounded-xl p-3 hover:bg-hover-strong">
                  <it.icon size={20} strokeWidth={1.7} className="mt-0.5 shrink-0 text-fg2" aria-hidden="true" />
                  <span><span className="block font-semibold">{it.title}</span><span className="mt-0.5 block text-sm text-fg2">{it.text}</span></span>
                </Link>
              </li>
            ))}
          </ul>
          <Link href="/institutions/register" onClick={close} className="mt-1 flex items-center gap-3 rounded-xl bg-accent px-4 py-3 font-semibold text-accent-on hover:bg-accent-hover">
            <Building2 size={19} aria-hidden="true" /> Register your institution
          </Link>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
