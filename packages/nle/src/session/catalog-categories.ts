import { resolveLocalizedText, type SupportedLocale } from "@hypit/project";
import type { NleStudioCatalogEntry } from "./protocol.js";

export type CatalogSubcategoryDefinition = {
  readonly id: string;
  readonly labels: Readonly<Record<SupportedLocale, string>>;
};

export const catalogSubcategories: Readonly<
  Partial<Record<NleStudioCatalogEntry["category"], readonly CatalogSubcategoryDefinition[]>>
> = {
  animation: [
    {
      id: "entrance",
      labels: {
        "zh-CN": "入场", "zh-TW": "進場", en: "Entrance", ja: "イン", ko: "등장",
        es: "Entrada", fr: "Entrée", de: "Eingang", pt: "Entrada",
      },
    },
    {
      id: "exit",
      labels: {
        "zh-CN": "出场", "zh-TW": "退場", en: "Exit", ja: "アウト", ko: "퇴장",
        es: "Salida", fr: "Sortie", de: "Ausgang", pt: "Saída",
      },
    },
  ],
  style: [
    {
      id: "edge",
      labels: {
        "zh-CN": "边缘", "zh-TW": "邊緣", en: "Edges", ja: "エッジ", ko: "테두리",
        es: "Bordes", fr: "Bords", de: "Kanten", pt: "Bordas",
      },
    },
    {
      id: "appearance",
      labels: {
        "zh-CN": "外观", "zh-TW": "外觀", en: "Appearance", ja: "外観", ko: "외관",
        es: "Apariencia", fr: "Apparence", de: "Aussehen", pt: "Aparência",
      },
    },
  ],
  transition: [
    {
      id: "dissolve",
      labels: {
        "zh-CN": "叠化", "zh-TW": "溶變", en: "Dissolve", ja: "ディゾルブ", ko: "디졸브",
        es: "Disolver", fr: "Fondu", de: "Überblenden", pt: "Dissolver",
      },
    },
  ],
};

export function catalogSubcategoryLabel(
  subcategory: CatalogSubcategoryDefinition,
  locale?: string,
): string {
  return resolveLocalizedText(subcategory.labels, locale, "en");
}
