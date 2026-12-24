import React, { useId } from "react";
import { isMacDesktop } from "@/lib/computerTool";

interface OsFolderIconProps {
  size?: number;
  open?: boolean;
  className?: string;
}

/**
 * 贴合系统原生质感的矢量文件夹图标：
 * - macOS：Finder 蓝分层圆角文件夹
 * - Windows / 其他桌面：Windows 11 Fluent 暖金文件夹
 */
export const OsFolderIcon: React.FC<OsFolderIconProps> = ({
  size = 18,
  open = false,
  className = "",
}) => {
  const uid = useId().replace(/:/g, "");
  const isMac = isMacDesktop();

  if (isMac) {
    const backId = `mac-fb-${uid}`;
    const frontId = `mac-ff-${uid}`;
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        aria-hidden="true"
        className={`shrink-0 ${className}`}
      >
        <defs>
          <linearGradient id={backId} x1="0" y1="3" x2="0" y2="19" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#5EB6F6" />
            <stop offset="100%" stopColor="#2F86D8" />
          </linearGradient>
          <linearGradient id={frontId} x1="0" y1="7" x2="0" y2="20.5" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#8ED1FF" />
            <stop offset="55%" stopColor="#5EB8FF" />
            <stop offset="100%" stopColor="#3B9AEF" />
          </linearGradient>
        </defs>
        <path
          d="M2.2 6.4C2.2 5.07 3.27 4 4.6 4H8.6C9.24 4 9.85 4.25 10.3 4.7L11.55 5.95C11.86 6.26 12.28 6.43 12.72 6.43H19.4C20.73 6.43 21.8 7.5 21.8 8.83V17.6C21.8 18.93 20.73 20 19.4 20H4.6C3.27 20 2.2 18.93 2.2 17.6V6.4Z"
          fill={`url(#${backId})`}
        />
        {open ? (
          <>
            <rect x="3.8" y="6.8" width="16.4" height="3.2" rx="1" fill="#F2F8FF" opacity="0.9" />
            <path
              d="M1.6 10.35C1.6 9.35 2.41 8.55 3.4 8.55H20.6C21.59 8.55 22.4 9.35 22.4 10.35L21.55 18.2C21.44 19.23 20.57 20 19.53 20H4.47C3.43 20 2.56 19.23 2.45 18.2L1.6 10.35Z"
              fill={`url(#${frontId})`}
            />
            <path
              d="M3.4 9.05H20.6C21.25 9.05 21.79 9.52 21.89 10.14"
              stroke="rgba(255,255,255,0.55)"
              strokeWidth="0.7"
              strokeLinecap="round"
            />
          </>
        ) : (
          <>
            <rect
              x="2.2"
              y="7.1"
              width="19.6"
              height="12.9"
              rx="2.35"
              fill={`url(#${frontId})`}
            />
            <path
              d="M4.55 7.55H19.45C20.55 7.55 21.45 8.45 21.45 9.55"
              stroke="rgba(255,255,255,0.5)"
              strokeWidth="0.7"
              strokeLinecap="round"
            />
            <path
              d="M2.2 17.5V17.6C2.2 18.93 3.27 20 4.6 20H19.4C20.73 20 21.8 18.93 21.8 17.6V17.5"
              stroke="rgba(18,74,132,0.22)"
              strokeWidth="0.8"
            />
          </>
        )}
      </svg>
    );
  }

  const backId = `win-fb-${uid}`;
  const frontId = `win-ff-${uid}`;
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      className={`shrink-0 ${className}`}
    >
      <defs>
        <linearGradient id={backId} x1="2" y1="3.5" x2="2" y2="19.5" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#F2B830" />
          <stop offset="100%" stopColor="#C98A0E" />
        </linearGradient>
        <linearGradient id={frontId} x1="2" y1="7" x2="2" y2="20" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#FFE488" />
          <stop offset="48%" stopColor="#FFD04C" />
          <stop offset="100%" stopColor="#EFAF1D" />
        </linearGradient>
      </defs>
      <path
        d="M2 6C2 4.9 2.9 4 4 4H8.55C9.12 4 9.66 4.24 10.04 4.67L11.2 5.95C11.48 6.26 11.88 6.44 12.3 6.44H20C21.1 6.44 22 7.34 22 8.44V18C22 19.1 21.1 20 20 20H4C2.9 20 2 19.1 2 18V6Z"
        fill={`url(#${backId})`}
      />
      {open ? (
        <>
          <rect x="4" y="7.1" width="16" height="3.2" rx="0.8" fill="#FFFDF5" opacity="0.94" />
          <path
            d="M1.45 10.8C1.35 9.85 2.09 9.02 3.04 9.02H20.96C21.91 9.02 22.65 9.85 22.55 10.8L21.72 18.42C21.62 19.32 20.86 20 19.95 20H4.05C3.14 20 2.38 19.32 2.28 18.42L1.45 10.8Z"
            fill={`url(#${frontId})`}
          />
          <path
            d="M3.04 9.52H20.96"
            stroke="rgba(255,255,255,0.68)"
            strokeWidth="0.7"
            strokeLinecap="round"
          />
        </>
      ) : (
        <>
          <path
            d="M2 9.4C2 8.41 2.81 7.6 3.8 7.6H8.6C9.12 7.6 9.62 7.39 9.99 7.01L10.67 6.32C11.02 5.96 11.5 5.76 12 5.76H20.2C21.19 5.76 22 6.57 22 7.56V18.1C22 19.15 21.15 20 20.1 20H3.9C2.85 20 2 19.15 2 18.1V9.4Z"
            fill={`url(#${frontId})`}
          />
          <path
            d="M3.6 8.15H8.65C9.18 8.15 9.68 7.94 10.05 7.56L10.72 6.88C11.06 6.53 11.53 6.34 12.02 6.34H20.2"
            stroke="rgba(255,255,255,0.62)"
            strokeWidth="0.7"
            strokeLinecap="round"
          />
          <path
            d="M2 17.8V18.1C2 19.15 2.85 20 3.9 20H20.1C21.15 20 22 19.15 22 18.1V17.8"
            stroke="rgba(148,92,0,0.28)"
            strokeWidth="0.8"
          />
        </>
      )}
    </svg>
  );
};
