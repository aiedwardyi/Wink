import { useI18n } from "@/lib/i18n";
import { startWords } from "./start-words";

export default function StartPhotoWord() {
  return startWords(useI18n().locale).addPhoto;
}
