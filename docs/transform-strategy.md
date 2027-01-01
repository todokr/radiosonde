# 変換方式の決定

PRD 8章の「変換方式は実装初期に検証する」に対する記録です。

**決定: ソースコードを直接変換する。ただし AST は位置を知るためだけに使い、編集はテキストの挿入で行う。**

## 比較

| 方式 | 既存ビルドへの影響 | レビュー | 判断 |
|---|---|---|---|
| ソースを直接変換（テキスト挿入） | なし。変換後もただの TypeScript / JavaScript | 通常の Diff として読める | 採用 |
| ソースを直接変換（AST を再出力） | なし | 無関係な行まで変わる | 不採用 |
| ビルド時変換（TypeScript transformer、Babel / SWC プラグイン） | ツールごとにプラグインが必要。tsx や Node の型除去のように、差し込み口がない実行方法もある | 計装がソースに現れない | 不採用 |

## 測ったこと

`examples/order-api` の 14 ファイル（272 行）で確かめました。

- **AST の再出力は関係のない行を変える。** 何も計装せずに出力し直しただけで、TypeScript の Printer は字下げの違いを除いて 93 行、Babel Generator は 136 行の差分になりました。テキスト挿入なら 0 行です。
- **変換後のソースは既存のツールをそのまま通る。** 計装したサンプルを tsc（ESM / CommonJS）、esbuild、SWC、tsx でそれぞれ処理して実行し、どれでも同じ Span が記録されました。

## 関数の包み方

```ts
async save(order: NewOrder): Promise<Order> {
  return withSpan("OrderRepository.save", async (): Promise<Order> => {
    // 元の本体。トークンは変わらない
  });
}
```

- アロー関数で包むので、`this`、`super`、`arguments` は元の意味のまま使えます。
- 戻り値の型注釈は内側にも写します。本体は元と同じ条件で型チェックされます。
- 適用の前に、次のことをメモリ上で確かめます。1つでも満たさなければファイルを書きません。
  - ラッパーを除いたトークン列が元と一致する
  - 新しいコンパイルエラーがない
- 推論される型が変わる関数（推論された型述語など）は、理由を表示してその関数だけスキップします。

## ヘルパーをプロジェクト側に置く理由

`withSpan` は `spanwise` パッケージから import せず、`spanwise-runtime.ts` としてプロジェクトに生成します。
PRD では `npm install -D spanwise` で入れるため、本番で `npm ci --omit=dev` をすると `spanwise` は存在しません。
生成したヘルパーが依存するのは `@opentelemetry/api` だけです。

## TypeScript のバージョン

TypeScript 7 のパッケージには従来の Compiler API（`ts.createProgram` など）がありません。
Spanwise は解析用に TypeScript 6 を自分の依存として持ちます。対象プロジェクトの TypeScript のバージョンは問いません。
対象側の `tsc` でも確かめたいときは、`apply.checkCommand` を設定します。
