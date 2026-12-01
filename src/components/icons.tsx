// Lucide icons (https://lucide.dev, ISC licence) as react-native-svg components.
// React Native can't render <svg> tags directly; these are the same paths.
// To add one: copy its <path>/<circle> elements from lucide.dev into a new
// component below (attributes are camelCase here: strokeWidth, not stroke-width).

import Svg, { Circle, Path, Rect } from "react-native-svg";
import type { ReactNode } from "react";

export type IconProps = { size?: number; color?: string; strokeWidth?: number };

function Icon({ size = 24, color = "#000", strokeWidth = 2, children }: IconProps & { children: ReactNode }) {
    return (
        <Svg
            width={size}
            height={size}
            viewBox="0 0 24 24"
            fill="none"
            stroke={color}
            strokeWidth={strokeWidth}
            strokeLinecap="round"
            strokeLinejoin="round"
        >
            {children}
        </Svg>
    );
}

export const ChevronLeftIcon = (p: IconProps) => (
    <Icon {...p}><Path d="m15 18-6-6 6-6" /></Icon>
);

export const ChevronRightIcon = (p: IconProps) => (
    <Icon {...p}><Path d="m9 18 6-6-6-6" /></Icon>
);

export const SearchIcon = (p: IconProps) => (
    <Icon {...p}><Path d="m21 21-4.34-4.34" /><Circle cx="11" cy="11" r="8" /></Icon>
);

export const MenuIcon = (p: IconProps) => (
    <Icon {...p}><Path d="M4 5h16" /><Path d="M4 12h16" /><Path d="M4 19h16" /></Icon>
);

export const XIcon = (p: IconProps) => (
    <Icon {...p}><Path d="M18 6 6 18" /><Path d="m6 6 12 12" /></Icon>
);

export const HouseIcon = (p: IconProps) => (
    <Icon {...p}>
        <Path d="M15 21v-8a1 1 0 0 0-1-1h-4a1 1 0 0 0-1 1v8" />
        <Path d="M3 10a2 2 0 0 1 .709-1.528l7-6a2 2 0 0 1 2.582 0l7 6A2 2 0 0 1 21 10v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
    </Icon>
);

export const LogOutIcon = (p: IconProps) => (
    <Icon {...p}>
        <Path d="m16 17 5-5-5-5" />
        <Path d="M21 12H9" />
        <Path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" />
    </Icon>
);

// File options (long press on a file or folder)

export const ExternalLinkIcon = (p: IconProps) => (
    <Icon {...p}>
        <Path d="M15 3h6v6" />
        <Path d="M10 14 21 3" />
        <Path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
    </Icon>
);

export const PencilIcon = (p: IconProps) => (
    <Icon {...p}>
        <Path d="M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z" />
        <Path d="m15 5 4 4" />
    </Icon>
);

export const MoveIcon = (p: IconProps) => (
    <Icon {...p}>
        <Path d="M12 2v20" />
        <Path d="m15 19-3 3-3-3" />
        <Path d="m19 9 3 3-3 3" />
        <Path d="M2 12h20" />
        <Path d="m5 9-3 3 3 3" />
        <Path d="m9 5 3-3 3 3" />
    </Icon>
);

export const CopyIcon = (p: IconProps) => (
    <Icon {...p}>
        <Rect width="14" height="14" x="8" y="8" rx="2" ry="2" />
        <Path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2" />
    </Icon>
);

export const TrashIcon = (p: IconProps) => (
    <Icon {...p}>
        <Path d="M10 11v6" />
        <Path d="M14 11v6" />
        <Path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6" />
        <Path d="M3 6h18" />
        <Path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
    </Icon>
);

export const InfoIcon = (p: IconProps) => (
    <Icon {...p}>
        <Circle cx="12" cy="12" r="10" />
        <Path d="M12 16v-4" />
        <Path d="M12 8h.01" />
    </Icon>
);

export const ArrowDownToLineIcon = (p: IconProps) => (
    <Icon {...p}>
        <Path d="M12 17V3" />
        <Path d="m6 11 6 6 6-6" />
        <Path d="M19 21H5" />
    </Icon>
);

// Transfers and folder actions

export const ArrowUpFromLineIcon = (p: IconProps) => (
    <Icon {...p}>
        <Path d="m18 9-6-6-6 6" />
        <Path d="M12 3v14" />
        <Path d="M5 21h14" />
    </Icon>
);

export const FolderIcon = (p: IconProps) => (
    <Icon {...p}>
        <Path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" />
    </Icon>
);

export const FileIcon = (p: IconProps) => (
    <Icon {...p}>
        <Path d="M6 22a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h8a2.4 2.4 0 0 1 1.704.706l3.588 3.588A2.4 2.4 0 0 1 20 8v12a2 2 0 0 1-2 2z" />
        <Path d="M14 2v5a1 1 0 0 0 1 1h5" />
    </Icon>
);

export const SquareIcon = (p: IconProps) => (
    <Icon {...p}><Rect width="18" height="18" x="3" y="3" rx="2" /></Icon>
);

export const SquareCheckIcon = (p: IconProps) => (
    <Icon {...p}><Rect width="18" height="18" x="3" y="3" rx="2" /><Path d="m9 12 2 2 4-4" /></Icon>
);

export const ClipboardCheckIcon = (p: IconProps) => (
    <Icon {...p}>
        <Rect width="8" height="4" x="8" y="2" rx="1" ry="1" />
        <Path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2" />
        <Path d="m9 14 2 2 4-4" />
    </Icon>
);

export const TerminalIcon = (p: IconProps) => (
    <Icon {...p}><Path d="M12 19h8" /><Path d="m4 17 6-6-6-6" /></Icon>
);