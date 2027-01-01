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

差分が小さい順に、安全に使える形を関数ごとに選びます。`apply.wrap` を `"body"` にすると、すべて 3 の形になります。

```ts
// 1. 名前を変えて、次の行で包む（関数宣言と、const に入れた関数）
async function placeOrderImpl(input: Input) {
  // 元の本体
}
export const placeOrder = traced("orders.placeOrder", placeOrderImpl);

// 2. 関数の値をそのまま包む（オブジェクトのプロパティ、ほかの関数に渡す関数）
export const loader = withAuth(traced("orders.loader", async ({ user }) => {
  // 元の本体
}));

// 3. 本体を包む（メソッドと、1 が使えない関数宣言）
async save(order: NewOrder): Promise<Order> {
  return withSpan("OrderRepository.save", async (): Promise<Order> => {
    // 元の本体。1 段深く字下げされる
  });
}
```

1 は関数の中に手を加えないので、formatter をかけても本体は動きません。2 は最初と最後の行だけが変わりますが、引数が複数行だと formatter が全体を字下げすることがあります。3 は本体の全行で字下げが変わるため、ほかの形が使えないときだけ選びます。

1 の形にすると関数宣言は `const` になります。関数宣言は宣言より前の行からも呼べますが、`const` は呼べません。次のどれかに当てはまる宣言は 3 で包みます。

- モジュールの読み込み中に、宣言より前のコードから呼ばれうる
- 循環 import に含まれるファイルにある
- オーバーロード、`export default`、`asserts` 型、入れ子の宣言、`new` や `.prototype` で使われる関数

どの形でも、次のことが成り立ちます。

- `this`、`super`、`arguments`、関数の `name` と `length` は元のままです。
- ファイルを書く前に、包みを除いたトークン列が元と一致することを確かめます。
- 型が変わるかコンパイルできない場合は、3 の形で試し直します。それでも型が変わる関数（推論された型述語を持つメソッドなど）は、理由を表示してスキップします。
- `apply.checkCommand` を設定した場合、コンパイルの確認はそのコマンドに任せます。失敗したら変更を取り消し、3 の形も試します。

## ヘルパーをプロジェクト側に置く理由

`withSpan` と `traced` は `radiosonde` パッケージから import せず、`radiosonde-runtime.ts` としてプロジェクトに生成します。
PRD では `npm install -D radiosonde` で入れるため、本番で `npm ci --omit=dev` をすると `radiosonde` は存在しません。
生成したヘルパーが依存するのは `@opentelemetry/api` だけです。

## TypeScript のバージョン

TypeScript 7 のパッケージには従来の Compiler API（`ts.createProgram` など）がありません。
Radiosonde は解析用に TypeScript 6 を自分の依存として持ちます。対象プロジェクトの TypeScript のバージョンは問いません。
対象側の `tsc` でも確かめたいときは、`apply.checkCommand` を設定します。
