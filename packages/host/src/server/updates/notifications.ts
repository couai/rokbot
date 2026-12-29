import {
  normalizeLocaleCode,
  resolveLocalizedReleaseNotes,
  type LocalizedReleaseNotesSource,
} from '@rokbot/protocol';
import type { UpdatePlatformKey } from './types.js';

function updatePlatformLabel(platform: UpdatePlatformKey): string {
  switch (platform) {
    case 'android':
      return 'Android';
    case 'ios':
      return 'iOS';
    case 'mac':
      return 'macOS';
    case 'win':
      return 'Windows';
    case 'linux':
      return 'Linux';
    case 'web':
      return 'Web';
    case 'host':
      return 'Host';
    case 'box':
      return 'Box';
  }
}

export function formatLocalizedUpdateNotification(params: {
  platform: UpdatePlatformKey;
  versionName: string;
  deltaCount: number;
  summary: LocalizedReleaseNotesSource;
  locale?: string | null;
}): { title: string; body: string; releaseNotes: string } {
  const code = normalizeLocaleCode(params.locale);
  const label = updatePlatformLabel(params.platform);
  const ver = params.versionName;
  const hasMobileDelta =
    (params.platform === 'android' || params.platform === 'ios') && params.deltaCount > 0;

  let title: string;
  let fallbackBody: string;
  switch (code) {
    case 'zh-CN':
      title = `发现 RokBot ${label} 新版本 v${ver}`;
      fallbackBody = hasMobileDelta
        ? '支持 RBDELTA1 增量更新，点击查看并下载安装。'
        : '点击查看更新详情并升级。';
      break;
    case 'zh-TW':
      title = `發現 RokBot ${label} 新版本 v${ver}`;
      fallbackBody = hasMobileDelta
        ? '支援 RBDELTA1 增量更新，點擊查看並下載安裝。'
        : '點擊查看更新詳情並升級。';
      break;
    case 'ja':
      title = `RokBot ${label} v${ver} が利用可能です`;
      fallbackBody = hasMobileDelta
        ? 'RBDELTA1 差分アップデートに対応。タップして詳細を確認しインストールしてください。'
        : 'タップして更新内容を確認しアップグレードしてください。';
      break;
    case 'ko':
      title = `RokBot ${label} v${ver} 업데이트 가능`;
      fallbackBody = hasMobileDelta
        ? 'RBDELTA1 증분 업데이트를 지원합니다. 탭하여 확인하고 설치하세요.'
        : '탭하여 업데이트 내용을 확인하고 업그레이드하세요.';
      break;
    case 'fr':
      title = `RokBot ${label} v${ver} disponible`;
      fallbackBody = hasMobileDelta
        ? 'Mise à jour différentielle RBDELTA1 disponible. Appuyez pour installer.'
        : 'Appuyez pour voir les notes de version et mettre à jour.';
      break;
    case 'de':
      title = `RokBot ${label} v${ver} verfügbar`;
      fallbackBody = hasMobileDelta
        ? 'RBDELTA1-Delta-Update verfügbar. Tippen zum Anzeigen und Installieren.'
        : 'Tippen, um die Versionshinweise anzuzeigen und zu aktualisieren.';
      break;
    case 'es':
      title = `RokBot ${label} v${ver} disponible`;
      fallbackBody = hasMobileDelta
        ? 'Actualización incremental RBDELTA1 disponible. Toca para instalar.'
        : 'Toca para ver las novedades y actualizar.';
      break;
    case 'pt':
    case 'pt-PT':
      title = `RokBot ${label} v${ver} disponível`;
      fallbackBody = hasMobileDelta
        ? 'Atualização incremental RBDELTA1 disponível. Toque para instalar.'
        : 'Toque para ver as novidades e atualizar.';
      break;
    case 'ru':
      title = `Доступна версия RokBot ${label} v${ver}`;
      fallbackBody = hasMobileDelta
        ? 'Доступно инкрементальное обновление RBDELTA1. Нажмите для установки.'
        : 'Нажмите, чтобы посмотреть изменения и обновиться.';
      break;
    case 'it':
      title = `RokBot ${label} v${ver} disponibile`;
      fallbackBody = hasMobileDelta
        ? 'Aggiornamento incrementale RBDELTA1 disponibile. Tocca per installare.'
        : 'Tocca per vedere le novità e aggiornare.';
      break;
    case 'vi':
      title = `Có bản cập nhật RokBot ${label} v${ver}`;
      fallbackBody = hasMobileDelta
        ? 'Hỗ trợ cập nhật gia tăng RBDELTA1. Nhấn để xem và cài đặt.'
        : 'Nhấn để xem chi tiết cập nhật và nâng cấp.';
      break;
    case 'th':
      title = `มี RokBot ${label} v${ver} ให้ใช้งานแล้ว`;
      fallbackBody = hasMobileDelta
        ? 'รองรับการอัปเดตแบบ RBDELTA1 แตะเพื่อดูและติดตั้ง'
        : 'แตะเพื่อดูรายละเอียดและอัปเดต';
      break;
    case 'id':
      title = `RokBot ${label} v${ver} tersedia`;
      fallbackBody = hasMobileDelta
        ? 'Pembaruan delta RBDELTA1 tersedia. Ketuk untuk memasang.'
        : 'Ketuk untuk melihat catatan rilis dan memperbarui.';
      break;
    case 'tr':
      title = `RokBot ${label} v${ver} hazır`;
      fallbackBody = hasMobileDelta
        ? 'RBDELTA1 artımlı güncellemesi mevcut. Yüklemek için dokunun.'
        : 'Sürüm notlarını görmek ve güncellemek için dokunun.';
      break;
    case 'ar':
      title = `يتوفر RokBot ${label} v${ver}`;
      fallbackBody = hasMobileDelta
        ? 'يتوفر تحديث RBDELTA1 التفاضلي. اضغط للعرض والتثبيت.'
        : 'اضغط لعرض ملاحظات الإصدار والتحديث.';
      break;
    case 'hi':
      title = `RokBot ${label} v${ver} उपलब्ध है`;
      fallbackBody = hasMobileDelta
        ? 'RBDELTA1 डेल्टा अपडेट उपलब्ध है। देखने और इंस्टॉल करने के लिए टैप करें।'
        : 'अपडेट विवरण देखने और अपग्रेड करने के लिए टैप करें।';
      break;
    case 'nl':
      title = `RokBot ${label} v${ver} beschikbaar`;
      fallbackBody = hasMobileDelta
        ? 'RBDELTA1-delta-update beschikbaar. Tik om te installeren.'
        : 'Tik om de releaseopmerkingen te bekijken en bij te werken.';
      break;
    case 'pl':
      title = `Dostępna wersja RokBot ${label} v${ver}`;
      fallbackBody = hasMobileDelta
        ? 'Dostępna aktualizacja przyrostowa RBDELTA1. Dotknij, aby zainstalować.'
        : 'Dotknij, aby zobaczyć zmiany i zaktualizować.';
      break;
    case 'uk':
      title = `Доступна версія RokBot ${label} v${ver}`;
      fallbackBody = hasMobileDelta
        ? 'Доступне інкрементальне оновлення RBDELTA1. Натисніть для встановлення.'
        : 'Натисніть, щоб переглянути зміни та оновитися.';
      break;
    default:
      title = `RokBot ${label} v${ver} Available`;
      fallbackBody = hasMobileDelta
        ? 'RBDELTA1 delta update available. Tap to view and install.'
        : 'Tap to view release notes and update.';
      break;
  }

  const releaseNotes = resolveLocalizedReleaseNotes(params.summary, code);
  const body = (releaseNotes ? releaseNotes.slice(0, 160) : '') || fallbackBody;
  return { title, body, releaseNotes };
}
