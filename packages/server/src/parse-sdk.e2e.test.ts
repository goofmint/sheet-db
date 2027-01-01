import Parse from "parse/node";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startParseSdk, stopParseSdk } from "../test/parse-sdk.ts";

const PASSWORD = crypto.randomUUID();
const CONTENT = [0, 1, 2, 253, 254, 255];
const NOT_FOUND = { code: Parse.Error.OBJECT_NOT_FOUND };

let server: Awaited<ReturnType<typeof startParseSdk>>;

beforeEach(async () => {
  server = await startParseSdk();
});
afterEach(stopParseSdk);

const signUp = (username: string) => Parse.User.signUp(username, PASSWORD, {});
const logIn = (username: string) => Parse.User.logIn(username, PASSWORD);
const create = (className: string, attributes: Parse.Attributes) =>
  new Parse.Object(className, attributes).save();
const titles = (objects: Parse.Object[]) =>
  objects.map((object) => object.get("title") as unknown);

/** シートのデータ行。空欄にした行も含む。 */
const dataRows = (sheetName: string) => server.sheetCells(sheetName).slice(2);

describe("Parse JavaScript SDK", () => {
  it("サインアップから削除までを通せる", async () => {
    // サインアップ
    const alice = await signUp("alice");
    expect(alice.id).toMatch(/^[A-Za-z0-9]{10}$/);
    expect(alice.getSessionToken()).toMatch(/^r:/);

    // ファイルとオブジェクトの作成。クラスのシートは最初の保存で作られる
    const file = new Parse.File("photo.png", CONTENT, "image/png");
    await file.save();
    const todo = new Parse.Object("Todo", { title: "milk", photo: file });
    todo.setACL(new Parse.ACL(alice));
    await todo.save();
    const id = todo.id!;
    expect(todo.createdAt).toBeInstanceOf(Date);

    // 本人は検索でき、ファイルも読める
    const query = () => new Parse.Query("Todo").equalTo("title", "milk");
    const [found] = await query().find();
    expect(found?.id).toBe(id);
    const photo = found?.get("photo") as Parse.File;
    expect(photo).toBeInstanceOf(Parse.File);
    expect(photo.url()).toBe(file.url());

    // 別のユーザーには見えず、更新も削除もできない
    await Parse.User.logOut();
    await signUp("bob");
    expect(await query().find()).toEqual([]);
    await expect(new Parse.Query("Todo").get(id)).rejects.toMatchObject(
      NOT_FOUND,
    );
    const stolen = new Parse.Object("Todo");
    stolen.id = id;
    await expect(stolen.save({ title: "beer" })).rejects.toMatchObject(
      NOT_FOUND,
    );
    await expect(stolen.destroy()).rejects.toMatchObject(NOT_FOUND);

    // 本人は削除でき、削除後は読めず、再び削除すると 101 になる
    await Parse.User.logOut();
    await logIn("alice");
    const own = await new Parse.Query("Todo").get(id);
    expect(own.get("title")).toBe("milk");
    await own.destroy();
    expect(await query().find()).toEqual([]);
    await expect(own.fetch()).rejects.toMatchObject(NOT_FOUND);
    await expect(own.destroy()).rejects.toMatchObject(NOT_FOUND);
    expect(
      dataRows("Todo")
        .flat()
        .every((cell) => cell === ""),
    ).toBe(true);
  });

  describe("ユーザー", () => {
    it("ログアウトするとセッションが無効になり、再びログインできる", async () => {
      const token = (await signUp("alice")).getSessionToken()!;
      expect((await Parse.User.me(token)).get("username")).toBe("alice");

      await Parse.User.logOut();
      expect(Parse.User.current()).toBeNull();
      await expect(Parse.User.me(token)).rejects.toMatchObject({
        code: Parse.Error.INVALID_SESSION_TOKEN,
      });

      const alice = await logIn("alice");
      expect(alice.getSessionToken()).not.toBe(token);
      expect(Parse.User.current()?.id).toBe(alice.id);
    });

    it("パスワードの誤りは 101、ユーザー名の重複は 202", async () => {
      await signUp("alice");
      await Parse.User.logOut();

      await expect(
        Parse.User.logIn("alice", crypto.randomUUID()),
      ).rejects.toMatchObject(NOT_FOUND);
      await expect(signUp("alice")).rejects.toMatchObject({
        code: Parse.Error.USERNAME_TAKEN,
      });
    });
  });

  describe("オブジェクト", () => {
    it("各型の値を保存し、同じ値を取得する", async () => {
      const due = new Date("2026-12-31T00:00:00.000Z");
      const { id } = await create("Todo", {
        title: "milk",
        count: 2,
        done: false,
        due,
        tags: ["a", "b"],
        detail: { shop: "x" },
        place: new Parse.GeoPoint(35.5, 139.5),
      });

      const todo = await new Parse.Query("Todo").get(id!);

      expect(todo.attributes).toMatchObject({
        title: "milk",
        count: 2,
        done: false,
        due,
        tags: ["a", "b"],
        detail: { shop: "x" },
      });
      const place = todo.get("place") as Parse.GeoPoint;
      expect(place).toBeInstanceOf(Parse.GeoPoint);
      expect([place.latitude, place.longitude]).toEqual([35.5, 139.5]);
    });

    it("更新と原子操作を反映する", async () => {
      const todo = await create("Todo", { title: "a", count: 1, tags: ["x"] });
      todo.set("title", "b");
      todo.increment("count", 2);
      todo.addUnique("tags", "y");
      await todo.save();
      expect(todo.get("count")).toBe(3);
      todo.unset("title");
      await todo.save();

      const saved = await new Parse.Query("Todo").get(todo.id!);
      expect(saved.has("title")).toBe(false);
      expect(saved.get("count")).toBe(3);
      expect(saved.get("tags")).toEqual(["x", "y"]);
    });

    it("大文字小文字だけが違うクラスには保存できず、元のクラスも読めない", async () => {
      await create("Todo", { title: "a" });

      await expect(create("todo", { title: "b" })).rejects.toMatchObject({
        code: Parse.Error.INVALID_CLASS_NAME,
      });
      expect(await new Parse.Query("todo").find()).toEqual([]);
      expect(titles(await new Parse.Query("Todo").find())).toEqual(["a"]);
    });

    it("saveAll と destroyAll は、バッチでまとめて処理する", async () => {
      const todos = ["a", "b"].map(
        (title) => new Parse.Object("Todo", { title }),
      );

      await Parse.Object.saveAll(todos);
      expect(await new Parse.Query("Todo").count()).toBe(2);
      await Parse.Object.destroyAll(todos);
      expect(await new Parse.Query("Todo").count()).toBe(0);
    });
  });

  describe("クエリ", () => {
    beforeEach(async () => {
      await Parse.Object.saveAll(
        ["a", "b", "c", "d"].map(
          (title, count) => new Parse.Object("Todo", { title, count }),
        ),
      );
    });

    const todos = () => new Parse.Query("Todo");

    it.each<[string, () => Parse.Query, string[]]>([
      ["equalTo", () => todos().equalTo("title", "b"), ["b"]],
      ["notEqualTo", () => todos().notEqualTo("title", "b"), ["a", "c", "d"]],
      [
        "範囲",
        () => todos().greaterThan("count", 0).lessThanOrEqualTo("count", 2),
        ["b", "c"],
      ],
      [
        "containedIn",
        () => todos().containedIn("title", ["a", "d"]),
        ["a", "d"],
      ],
      ["startsWith", () => todos().startsWith("title", "c"), ["c"]],
      [
        "or",
        () =>
          Parse.Query.or(
            todos().equalTo("title", "a"),
            todos().equalTo("count", 3),
          ),
        ["a", "d"],
      ],
      [
        "並び順とページング",
        () => todos().descending("count").skip(1).limit(2),
        ["c", "b"],
      ],
    ])("%s", async (_, query, expected) => {
      expect(titles(await query().find())).toEqual(expected);
    });

    it("first・count・withCount・select を使える", async () => {
      const first = await todos().descending("count").select("title").first();
      expect(first?.get("title")).toBe("d");
      expect(first?.has("count")).toBe(false);
      expect(await todos().greaterThan("count", 1).count()).toBe(2);
      expect(await todos().limit(1).withCount().find()).toMatchObject({
        count: 4,
        results: [{}],
      });
    });

    it("include は Pointer の参照先を展開する", async () => {
      const todo = await todos().equalTo("title", "a").first();
      await create("Comment", { body: "hi", todo });

      const plain = await new Parse.Query("Comment").first();
      const target = plain?.get("todo") as Parse.Object;
      expect(target.id).toBe(todo?.id);
      expect(target.has("title")).toBe(false);

      const included = await new Parse.Query("Comment").include("todo").first();
      expect((included?.get("todo") as Parse.Object).get("title")).toBe("a");
    });
  });

  describe("ファイル", () => {
    it("内容をストレージに保存し、直接 URL を返す", async () => {
      await signUp("alice");

      const file = new Parse.File("photo.png", CONTENT, "image/png");
      await file.save();

      expect(file.name()).toMatch(/^[0-9a-f]{64}\.png$/);
      expect(file.url()).toBe(server.storage.publicUrl(file.name()));
      expect(server.storage.files.get(file.name())).toEqual({
        bytes: Uint8Array.from(CONTENT),
        contentType: "image/png",
      });
    });

    it("ログインしていなければ保存できない", async () => {
      await expect(
        new Parse.File("photo.png", CONTENT).save(),
      ).rejects.toMatchObject({ code: Parse.Error.SESSION_MISSING });
      expect(server.storage.files.size).toBe(0);
    });
  });

  describe("ACL", () => {
    it("既定では誰でも読み書きできる", async () => {
      await signUp("alice");
      const { id } = await create("Todo", { title: "a" });
      await Parse.User.logOut();

      const todo = await new Parse.Query("Todo").get(id!);
      const acl = todo.getACL();
      expect(acl?.getPublicReadAccess()).toBe(true);
      expect(acl?.getPublicWriteAccess()).toBe(true);
      await todo.save({ title: "b" });
      await todo.destroy();
      expect(await new Parse.Query("Todo").count()).toBe(0);
    });

    it("公開の読み取りだけを許すと、本人以外は更新も削除もできない", async () => {
      const acl = new Parse.ACL(await signUp("alice"));
      acl.setPublicReadAccess(true);
      const { id } = await create("Todo", { title: "a", ACL: acl });
      await Parse.User.logOut();
      await signUp("bob");

      const todo = await new Parse.Query("Todo").get(id!);
      await expect(todo.save({ title: "b" })).rejects.toMatchObject(NOT_FOUND);
      await expect(todo.destroy()).rejects.toMatchObject(NOT_FOUND);
      expect(titles(await new Parse.Query("Todo").find())).toEqual(["a"]);
    });

    it("マスターキーは ACL を無視する", async () => {
      const { id } = await create("Todo", { title: "a", ACL: new Parse.ACL() });
      const query = new Parse.Query("Todo");

      await expect(query.get(id!)).rejects.toMatchObject(NOT_FOUND);
      const todo = await query.get(id!, { useMasterKey: true });
      expect(todo.get("title")).toBe("a");
    });
  });
});
