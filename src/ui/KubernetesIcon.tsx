import type { SVGProps } from "react";

export function KubernetesIcon({ size = 16, ...props }: SVGProps<SVGSVGElement> & { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.45"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
      {...props}
    >
      <path d="M12 2.7 19.2 6.2 21 14l-5 6.2H8L3 14l1.8-7.8L12 2.7Z" />
      <circle cx="12" cy="12" r="2.15" />
      <path d="M12 9.85V6.2M14 10.4l2.85-2.3M14.1 12.45l3.55.8M13.2 13.75l1.55 3.3M10.8 13.75l-1.55 3.3M9.9 12.45l-3.55.8M10 10.4 7.15 8.1" />
    </svg>
  );
}
