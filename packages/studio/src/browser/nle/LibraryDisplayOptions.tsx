import { studioText as localize } from "./studio-locale.js";
import { Menu } from "@base-ui/react/menu";
import { ArrowDownWideNarrow, Check, ChevronDown, LayoutGrid, List, ListFilter } from "lucide-react";
import type { ReactNode } from "react";
import { IconButton } from "./common.js";
import { libraryTypeLabels, type LibraryFilter, type LibrarySort } from "./library-media.js";

type Choice<T extends string> = { readonly value: T; readonly label: string; readonly english: string };

const sortFields: readonly Choice<LibrarySort["field"]>[] = [
  { value: "adoptedAt", label: "导入时间", english: "Import time" },
  { value: "name", label: "名称", english: "Name" },
  { value: "duration", label: "时长", english: "Duration" },
];
const sortDirections = {
  adoptedAt: [{ value: "ascending", label: "远-近", english: "Oldest-newest" }, { value: "descending", label: "近-远", english: "Newest-oldest" }],
  name: [{ value: "ascending", label: "A-Z", english: "A-Z" }, { value: "descending", label: "Z-A", english: "Z-A" }],
  duration: [{ value: "ascending", label: "短-长", english: "Shortest-longest" }, { value: "descending", label: "长-短", english: "Longest-shortest" }],
} satisfies Record<LibrarySort["field"], readonly Choice<LibrarySort["direction"]>[]>;
const filters: readonly Choice<LibraryFilter>[] = [
  { value: "all", label: "全部", english: "All" },
  { value: "video", label: libraryTypeLabels.video, english: "Videos" },
  { value: "image", label: libraryTypeLabels.image, english: "Images" },
  { value: "audio", label: libraryTypeLabels.audio, english: "Audio" },
  { value: "lut", label: libraryTypeLabels.lut, english: "LUTs" },
  { value: "font", label: libraryTypeLabels.font, english: "Fonts" },
  { value: "lottie", label: libraryTypeLabels.lottie, english: "Lottie" },
  { value: "model-3d", label: libraryTypeLabels["model-3d"], english: "3D Models" },
  { value: "data", label: libraryTypeLabels.data, english: "Data" },
];

function Choices<T extends string>({ label, value, options, onChange, closeOnClick = true }: {
  readonly label: string;
  readonly value: T;
  readonly options: readonly Choice<T>[];
  readonly onChange: (value: T) => void;
  readonly closeOnClick?: boolean;
}) {
  return <Menu.RadioGroup aria-label={label} className="library-menu-choices" value={value} onValueChange={onChange}>
    {options.map(option => <Menu.RadioItem className="dropdown-item" key={option.value} value={option.value} closeOnClick={closeOnClick}>
      {localize(option.label, option.english)}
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
  const viewLabel = listView ? localize("切换为网格视图", "Switch to grid view") : localize("切换为列表视图", "Switch to list view");
  const ViewIcon = listView ? LayoutGrid : List;
  const filtered = filter !== "all";
  return <div className="library-display-options">
    <IconButton className="library-display-trigger" label={viewLabel} data-list={listView} onClick={onToggleView}>
      <ViewIcon size={17} strokeWidth={1.7}/>
    </IconButton>
    <Menu.Root modal={false}>
      <Menu.Trigger className="icon-button library-display-trigger library-display-dropdown" aria-label={localize("排序", "Sort")} title={localize("排序", "Sort")}>
        <ArrowDownWideNarrow size={16}/><ChevronDown size={10}/>
      </Menu.Trigger>
      <Popup label={localize("排序", "Sort")}>
        <Choices label={localize("排序字段", "Sort by")} value={sort.field} options={sortFields} closeOnClick={false}
          onChange={field => onSort({ ...sort, field })}/>
        <Menu.Separator className="library-menu-separator"/>
        <Choices label={localize("排序方向", "Sort direction")} value={sort.direction} options={sortDirections[sort.field]} closeOnClick={false}
          onChange={direction => onSort({ ...sort, direction })}/>
      </Popup>
    </Menu.Root>
    <Menu.Root modal={false}>
      <Menu.Trigger className="icon-button library-display-trigger library-display-dropdown" aria-label={localize("筛选", "Filter")} title={localize("筛选", "Filter")}
        data-filtered={filtered}>
        <ListFilter size={16}/><ChevronDown size={10}/>
      </Menu.Trigger>
      <Popup label={localize("筛选", "Filter")}><Choices label={localize("素材类型", "Media type")} value={filter} options={filters} onChange={onFilter}/></Popup>
    </Menu.Root>
  </div>;
}
