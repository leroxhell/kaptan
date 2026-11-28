import packageInfo from "../../package.json";

export const APP_VERSION = packageInfo.version;

export type ReleaseHighlightIcon =
  | "performance"
  | "operations"
  | "safety"
  | "search"
  | "workspaces"
  | "portforward"
  | "terminal"
  | "cards"
  | "ai"
  | "island"
  | "storage"
  | "nodes"
  | "editor"
  | "settings";

export interface ReleaseHighlight {
  icon: ReleaseHighlightIcon;
  label: string;
  title: string;
  description: string;
}

export interface ReleaseNotes {
  version: string;
  title: string;
  summary: string;
  highlights: ReleaseHighlight[];
}

export const LATEST_RELEASE_NOTES: ReleaseNotes = {
  version: APP_VERSION,
  title: "Островок у выреза, файлы контейнера и Node пачкой",
  summary:
    "Кластеры переключаются с выреза экрана, у Pod и PVC появилась вкладка «Файлы», несколько Node обрабатываются сразу, а ресурс находится по имени ещё до загрузки списка. Настройки собраны в одно окно, релизы Helm открываются карточками рядом с ресурсами.",
  highlights: [
    {
      icon: "island",
      label: "Островок у выреза экрана",
      title: "Кластеры одним движением",
      description:
        "Наведите на вырез MacBook: из него раскрывается список кластеров с их статусом. Клик переключает Kaptan на кластер и поднимает окно, ⌘-клик добавляет кластер к показанным или убирает его. Когда указатель уходит, островок закрывается сам. Выключается в Настройки → Внешний вид.",
    },
    {
      icon: "storage",
      label: "Файлы",
      title: "Файловая система контейнера",
      description:
        "У Pod и PVC появилась вкладка «Файлы»: папки, права, владелец и время изменения. Текстовый файл открывается в приложении, файл или папка архивом tar скачивается. PVC читается через Pod, который его монтирует; если такого нет, служебный Pod создаётся одной кнопкой и так же удаляется. Ничего не читается, пока вкладка не открыта.",
    },
    {
      icon: "nodes",
      label: "Node",
      title: "Cordon, Uncordon и Drain пачкой",
      description:
        "Выделите несколько Node в списке: Cordon и Uncordon применяются ко всем сразу. Drain идёт по очереди, с новой проверкой перед каждой нодой, и останавливается на первой, которая не завершилась. Окно очереди можно свернуть и работать дальше, а прогресс виден в строке состояния.",
    },
    {
      icon: "search",
      label: "Поиск",
      title: "Ресурс по имени ещё до загрузки списка",
      description:
        "Пока большой список грузится, имя ищется только по именам ресурсов этого типа, и подходящие строки появляются сразу. Полное имя находится одним запросом. Остальные колонки, выделение и действия подключаются, когда список догрузится.",
    },
    {
      icon: "editor",
      label: "Редактор YAML",
      title: "Легко выйти из правки",
      description:
        "«Отменить изменения» отбрасывает правку одной кнопкой, а закрытие карточки спрашивает, оставить её или убрать. Если ресурс изменился в кластере, «Перенести правку на новую версию» накладывает ваши поля на его текущую версию. Карточка, которая не смогла отрисоваться, больше не закрывает приложение.",
    },
    {
      icon: "settings",
      label: "Настройки",
      title: "Одно окно по разделам",
      description:
        "Внешний вид, Списки ресурсов, Logs и терминал, AI-ассистент, Кластеры и Helm, О Kaptan: каждый раздел на одном экране, и окно открывается на последнем. «Избранное» в боковой панели и его ⌘1–⌘9 настраиваются там же, как и общий поиск с namespace для всех списков. Изменения консольных пресетов ложатся поверх пресета и следуют теме.",
    },
    {
      icon: "cards",
      label: "Helm",
      title: "Релизы открываются карточками",
      description:
        "Релиз Helm открывается карточкой в боковой панели рядом с ресурсами: своя вкладка со статусом, закрепление, сохранение в рабочем пространстве. Полная страница релиза остаётся доступной из карточки.",
    },
    {
      icon: "safety",
      label: "Безопасность действий",
      title: "Видно, что заденет Delete",
      description:
        "Перед Delete Kaptan проверяет кластер и перечисляет, что зависит от ресурса: кто его использует и что затронет удаление. Нажать Delete нельзя, пока идёт проверка; если что-то прочитать не удалось, окно говорит, что проверка неполная. Окно долгого действия можно свернуть: действие продолжится и сообщит о результате.",
    },
  ],
};

const LAST_SEEN_VERSION_KEY = "kaptan.releaseNotes.lastSeenVersion";

export function shouldShowLatestReleaseNotes(): boolean {
  try {
    return localStorage.getItem(LAST_SEEN_VERSION_KEY) !== LATEST_RELEASE_NOTES.version;
  } catch {
    return true;
  }
}

export function markLatestReleaseNotesSeen(): void {
  try {
    localStorage.setItem(LAST_SEEN_VERSION_KEY, LATEST_RELEASE_NOTES.version);
  } catch {
  }
}
