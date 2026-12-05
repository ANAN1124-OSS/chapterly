// 审计 P1 · C4 的 storage 侧闸门：两处「逐字重复」收成各一份实现。
//
// 收编前：
//   · 「按章节 id 找下标，找不到抛 CHAPTER_NOT_FOUND」在 6 个写盘入口里逐字重复 6 遍
//     （移到卷 / 拖到某卷某位置 / 重命名 / 改章节信息 / 删除章节 / 拖拽排序）；
//   · 单文件还原与整组还原各写一遍「书里已有同名文件 → 先复制进 _trash/还原前备份-* →
//     读备份 → 原子写回」。
// 行为由 tests/storage-chapter.test.js 的还原 / 删除 / 拖拽用例覆盖；这里只钉「不许再长出第二份」，
// 以及两个容易被顺手改坏的点：错误码 / 文案不变、单文件还原仍然先建好带时间戳的反向备份目录。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const SRC = fs.readFileSync(path.join(ROOT, 'core/storage.js'), 'utf8');
const countOf = (needle) => SRC.split(needle).length - 1;

test('chapterIndexOrThrow：6 个写盘入口共用一份「找不到就抛 CHAPTER_NOT_FOUND」', () => {
  assert.equal(countOf('function chapterIndexOrThrow('), 1, '收口函数只该定义一次');
  assert.equal(countOf('chapterIndexOrThrow(meta, chapterId)'), 7, '定义 + 6 处调用');
  // 收口前 chaptersLib.findChapterIndex 在 storage.js 里有 6 处；收口后只该在 helper 里剩 1 处
  assert.equal(countOf('chaptersLib.findChapterIndex('), 1, '找下标的实现只该留在 helper 里');
  assert.equal(countOf("throw new StorageError('CHAPTER_NOT_FOUND'"), 1, 'CHAPTER_NOT_FOUND 只该从 helper 抛');
  // 错误码与文案逐字不变（main / preload 直接把它转成界面提示）
  assert.ok(
    SRC.includes("throw new StorageError('CHAPTER_NOT_FOUND', '章节不存在（可能已被删除）');"),
    'CHAPTER_NOT_FOUND 的提示文案被改了'
  );
});

test('copyHistoryEntryToBook / backupCurrentToRestoreDir：三处还原共用「先反向备份再原子写回」', () => {
  assert.equal(countOf('function copyHistoryEntryToBook('), 1, '收口函数只该定义一次');
  assert.equal(countOf('copyHistoryEntryToBook('), 3, '定义 + 2 处调用（单文件 / 整组）');
  assert.equal(countOf('function backupCurrentToRestoreDir('), 1, '反向备份只该有这一份实现');
  assert.equal(countOf('backupCurrentToRestoreDir('), 3, '定义 + 2 处调用（替换备份还原 / copyHistoryEntryToBook 内）');
  // resolveHistoryPath 只剩 helper 与「删除章放回」那一处（那个流程不覆盖已有文件，不适用本 helper）；
  // 1.5.0 P2-3 的两处还原预检（单文件 / 整组）也走同一个解析入口 —— 只是多一道 stat.size 闸门，
  // 不是第二份解析实现（实现仍只有 core/history.js 一份、storage 里这一处调用形式也只有一种）。
  assert.equal(countOf('historyLib.resolveHistoryPath('), 4, '备份路径解析不该再有第二份实现');
  // 审计修复 #3（E3）：原文备份统一走 copyReadableChapterToBackup（atomicCopyFile + 复制后尺寸校验），
  // 替换 / 整理 / 还原前三处共用这一份实现，storage.js 里不许再有裸 fs.copyFile。
  assert.equal(countOf('copyReadableChapterToBackup('), 4, '定义 + 3 处调用（替换 / 整理 / 还原前备份）');
  assert.equal(countOf('fs.copyFile('), 0, '备份复制不许再退回裸 fs.copyFile（半截备份会被还原成正文）');
  assert.ok(
    /await copyHistoryEntryToBook\(bookPath, group, entry, restoreDir\);\s*\n\s*restored \+= 1;/.test(SRC),
    '整组还原的循环应直接复用 helper'
  );
  // 替换备份还原仍然需要记录「到底备份没备份」来拼失败提示
  assert.ok(
    /if \(await backupCurrentToRestoreDir\(bookPath, entry\.name, restoreDir\)\) safetyCopied = true;/.test(SRC),
    '替换备份还原的 safetyCopied 语义被改坏了'
  );
});

test('单文件还原仍先建好带时间戳的反向备份目录（restoreBackupDir 返回值语义不变）', () => {
  // A4-STORAGE-03：书内 _trash 目录统一经 ensureBookTrashDir（先确认书还在、不重建影子目录）；
  // 语义不变：还原前先建好带时间戳的反向备份目录，再写回。
  // A4U-14：书里已经没有这一章时不再建空的还原前备份目录；有当前内容时仍先建好再写回。
  assert.ok(
    /const restoreDir = await uniqueTrashDir\(trashDir, RESTORE_BACKUP_PREFIX\);[\s\S]{0,400}?const hasCurrentChapter = await exists\(path\.join\(bookPath, entry\.name\)\);[\s\S]{0,200}?if \(hasCurrentChapter\) \{[\s\S]{0,160}?await ensureBookTrashDir\(bookPath, restoreDir\);[\s\S]{0,120}?await copyHistoryEntryToBook\(/.test(
      SRC
    ),
    '单文件还原：有当前内容时先建好 restoreDir 再写回（没内容时不建空目录）'
  );
  assert.match(SRC, /restoreBackupDir: hasCurrentChapter \? restoreDir : null/, 'restoreBackupDir 只在真的建了目录时返回');
});
