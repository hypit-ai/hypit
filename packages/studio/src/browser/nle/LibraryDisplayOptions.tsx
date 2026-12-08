import { Menu } from "@base-ui/react/menu";
import { ArrowDownWideNarrow, Check, ChevronDown, LayoutGrid, List, ListFilter } from "lucide-react";
import type { ReactNode } from "react";
import { IconButton } from "./common.js";
import { useNleT, type NleMessageKey } from "./i18n.js";
import type { LibraryFilter, LibrarySort } from "./library-media.js";

type Choice<T extends string> = { readonly value: T; readonly labelKey?: NleMessageKey; readonly literal?: string };

const sortFields: readonly Choice<LibrarySort["field"]>[] = [
  { value: "adoptedAt", labelKey: "library.sort.adoptedAt" },
  { value: "name", labelKey: "library.sort.name" },
  { value: "duration", labelKey: "library.sort.duration" },
];
const sortDirections = {
  adoptedAt: [{ value: "ascending", labelKey: "library.sort.oldestNewest" }, { value: "descending", labelKey: "library.sort.newestOldest" }],
  name: [{ value: "ascending", literal: "A–Z" }, { value: "descending", literal: "Z–A" }],
  duration: [{ value: "ascending", labelKey: "library.sort.shortLong" }, { value: "descending", labelKey: "library.sort.longShort" }],
} satisfies Record<LibrarySort["field"], readonly Choice<LibrarySort["direction"]>[]>;
const filters: readonly Choice<LibraryFilter>[] = [
  { value: "all", labelKey: "library.filter.all" },
  { value: "video", labelKey: "library.media.video" },
  { value: "image", labelKey: "library.media.image" },
  { value: "audio", labelKey: "library.media.audio" },
  { value: "lut", labelKey: "bin.stock.lut" },
  { value: "font", labelKey: "library.media.font" },
  { value: "lottie", labelKey: "bin.stock.lottie" },
  { value: "model-3d", labelKey: "library.media.model3d" },
  { value: "data", labelKey: "library.media.data" },
];

function Choices<T extends string>({ label, value, options, onChange, closeOnClick = true }: {
  readonly label: string;
  readonly value: T;
  readonly options: readonly Choice<T>[];
  readonly onChange: (value: T) => void;
  readonly closeOnClick?: boolean;
}) {
  const t = useNleT();
  return <Menu.RadioGroup aria-label={label} className="library-menu-choices" value={value} onValueChange={onChange}>
    {options.map(option => <Menu.RadioItem className="dropdown-item" key={option.value} value={option.value} closeOnClick={closeOnClick}>
      {option.labelKey !== undefined ? t(option.labelKey) : option.literal}
      <Menu.RadioItemIndicator className="dropdown-item-check"><Check size={14}/></Menu.RadioItemIndicator>
    </Menu.RadioItem>)}
  </Menu.RadioGroup>;
}

function Popup({ label, children }: {
  readonly label: string;
  readonly children: ReactNode;
}) {
  return <Menu.Portal>
    <Menu.Positioner className="dropdown-positioner" side="bottom" align="end" sideOffset={5} collisionPadding={10}>
      <Menu.Popup className="dropdown-content dropdown-menu library-options-menu" aria-label={label}>
        {children}
      </Menu.Popup>
    </Menu.Positioner>
  </Menu.Portal>;
}

export function LibraryDisplayOptions({ listView, onToggleView, sort, onSort, filter, onFilter }: {
  readonly listView: boolean;
  readonly onToggleView: () => void;
  readonly sort: LibrarySort;
  readonly onSort: (sort: LibrarySort) => void;
  readonly filter: LibraryFilter;
  readonly onFilter: (filter: LibraryFilter) => void;
}) {
  const t = useNleT();
  const viewLabel = listView ? t("library.view.toGrid") : t("library.view.toList");
  const ViewIcon = listView ? LayoutGrid : List;
  const filtered = filter !== "all";
  return <div className="library-display-options">
    <IconButton className="library-display-trigger" label={viewLabel} data-list={listView} onClick={onToggleView}>
      <ViewIcon size={17} strokeWidth={1.7}/>
    </IconButton>
    <Menu.Root modal={false}>
      <Menu.Trigger className="icon-button library-display-trigger library-display-dropdown" aria-label={t("library.sort")} title={t("library.sort")}>
        <ArrowDownWideNarrow size={16}/><ChevronDown size={10}/>
      </Menu.Trigger>
      <Popup label={t("library.sort")}>
        <Choices label={t("library.sortBy")} value={sort.field} options={sortFields} closeOnClick={false}
          onChange={field => onSort({ ...sort, field })}/>
        <Menu.Separator className="library-menu-separator"/>
        <Choices label={t("library.sortDirection")} value={sort.direction} options={sortDirections[sort.field]} closeOnClick={false}
          onChange={direction => onSort({ ...sort, direction })}/>
      </Popup>
    </Menu.Root>
    <Menu.Root modal={false}>
      <Menu.Trigger className="icon-button library-display-trigger library-display-dropdown" aria-label={t("library.filter")} title={t("library.filter")}
        data-filtered={filtered}>
        <ListFilter size={16}/><ChevronDown size={10}/>
      </Menu.Trigger>
      <Popup label={t("library.filter")}><Choices label={t("library.filter.mediaType")} value={filter} options={filters} onChange={onFilter}/></Popup>
    </Menu.Root>
  </div>;
}
