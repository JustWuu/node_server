import { initializeApp } from "firebase/app"
import {
  getFirestore,
  collection,
  doc,
  getDoc,
  getDocs,
  query,
  where,
  WhereFilterOp,
  serverTimestamp,
  runTransaction,
  orderBy,
  limit,
  writeBatch,
  setDoc,
  onSnapshot,
} from "firebase/firestore"
import { getAuth, signInWithEmailAndPassword } from "firebase/auth"
import { getStorage, ref, getBytes, getDownloadURL } from "firebase/storage"
import { generateRandomString } from "@/utils/useRandom.js"

initializeApp({
  apiKey: process.env.FB_API_KEY,
  authDomain: process.env.FB_AUTH_DOMAIN,
  projectId: process.env.FB_PROJECT_ID,
  storageBucket: process.env.FB_STORAGE_BUCKET,
  messagingSenderId: process.env.FB_MESSAGING_SENDER_ID,
  appId: process.env.FB_APP_ID,
})

const db = getFirestore()
// getAuth、getStorage 用到時才呼叫：getAuth 在 API key 無效時會直接拋錯，不可影響其他功能啟動

const errorMessage = {
  "permission-denied": "權限不足",
  "no-such-document": "查無資料",
}

/**
 * 返回整個collection下的document組成的陣列
 */
export async function getCollection(col: string): Promise<any> {
  try {
    const querySnapshot = await getDocs(collection(db, col))
    const array: object[] = []
    querySnapshot.forEach((doc) => {
      if (doc.data()) {
        array.push(doc.data())
      } else {
        throw "no-such-document"
      }
    })

    return array
  } catch (error: any) {
    console.log("error:", error)
    return []
  }
}
/**
 * 依單一欄位條件查詢collection，返回document組成的陣列
 */
export async function queryCollection(
  col: string,
  field: string,
  op: WhereFilterOp,
  value: unknown
): Promise<any[]> {
  try {
    const querySnapshot = await getDocs(
      query(collection(db, col), where(field, op, value))
    )
    return querySnapshot.docs.map((doc) => doc.data())
  } catch (error: any) {
    console.log("error:", error)
    return []
  }
}
/**
 * 返回該collection下的該document資料
 */
export async function getDocument(col: string, document: string): Promise<any> {
  try {
    const docSnap = await getDoc(doc(db, col, document))

    if (docSnap.exists()) {
      return docSnap.data()
    } else {
      throw "no-such-document"
    }
  } catch (error: any) {
    console.log("error:", error)
    return undefined
  }
}
/**
 * 在該doc建立新資料，相同doc內的同id會被取代
 */
export async function setDocument(
  col: string,
  document: string,
  params: object
): Promise<any> {
  try {
    await runTransaction(db, async (transaction) => {
      const sfDoc = await transaction.get(doc(db, col, document))
      if (sfDoc.exists()) {
        throw "Document exist"
      }

      transaction.set(doc(db, col, document), params)
    })

    return `${col}/${document} Set`
  } catch (error: any) {
    const errorCode = error.code
    console.log(errorCode)

    if (error === "Document exist") {
      throw "檔案已存在"
    }
    throw errorMessage[`${errorCode}`] + `(${col}/${document})`
  }
}
/**
 * 在該doc建立資料，取名為亂數
 * 帶入一個空id，會自動替換成隨機id
 */
export async function addDocument(col: string, params: object): Promise<any> {
  try {
    const randomId = generateRandomString(6)
    await runTransaction(db, async (transaction) => {
      transaction.set(doc(db, col, randomId), { ...params, id: randomId })
    })

    return `${col}/${randomId} Add`
  } catch (error: any) {
    const errorCode = error.code
    console.log(errorCode)

    throw errorMessage[`${errorCode}`] + `(${col})`
  }
}
/**
 * 更新該doc資料
 */
export async function updateDocument(
  col: string,
  document: string,
  params: object
): Promise<any> {
  try {
    await runTransaction(db, async (transaction) => {
      transaction.update(doc(db, col, document), {
        ...params,
        timestamp: serverTimestamp(),
      })
    })

    return `${col}/${document} Update`
  } catch (error: any) {
    const errorCode = error.code
    console.log(errorCode)

    throw errorMessage[`${errorCode}`] + `(${col}/${document})`
  }
}
/**
 * 刪除doc
 */
export async function deleteDocument(
  col: string,
  document: string
): Promise<any> {
  try {
    await runTransaction(db, async (transaction) => {
      transaction.delete(doc(db, col, document))
    })

    return `${col}/${document} Delete`
  } catch (error: any) {
    const errorCode = error.code
    console.log(errorCode)

    throw errorMessage[`${errorCode}`] + `(${col}/${document})`
  }
}

/**
 * 合併寫入doc，不存在時建立，存在時只更新傳入的欄位（巢狀物件也合併）
 */
export async function mergeDocument(
  col: string,
  document: string,
  params: object
): Promise<void> {
  await setDoc(doc(db, col, document), params, { merge: true })
}
/**
 * 刪除整個collection下的所有document，回傳刪除筆數
 */
export async function deleteCollection(col: string): Promise<number> {
  const querySnapshot = await getDocs(collection(db, col))
  // writeBatch 單次上限 500 筆
  for (let i = 0; i < querySnapshot.docs.length; i += 500) {
    const batch = writeBatch(db)
    querySnapshot.docs.slice(i, i + 500).forEach((d) => batch.delete(d.ref))
    await batch.commit()
  }
  return querySnapshot.size
}

/**
 * 以 bot 專用帳號登入，Firestore 規則只允許此帳號讀寫 linebot、對 machines 下指令
 * 伺服器啟動時登入一次；未設定 FB_BOT_EMAIL、FB_BOT_PASSWORD 時回傳 false
 */
export async function signInBot(): Promise<boolean> {
  const auth = getAuth()
  if (auth.currentUser) return true
  const email = process.env.FB_BOT_EMAIL
  const password = process.env.FB_BOT_PASSWORD
  if (!email || !password) return false
  await signInWithEmailAndPassword(auth, email, password)
  return true
}
/**
 * 監聽文件直到 done 成立，逾時或發生錯誤時回傳最後讀到的資料（可能為 undefined）
 */
export function waitForDocument(
  col: string,
  document: string,
  done: (data: any) => boolean,
  timeoutMs: number
): Promise<any> {
  return new Promise((resolve) => {
    let last: any
    const finish = () => {
      clearTimeout(timer)
      unsubscribe()
      resolve(last)
    }
    const timer = setTimeout(finish, timeoutMs)
    const unsubscribe = onSnapshot(
      doc(db, col, document),
      (snap) => {
        last = snap.data()
        if (last && done(last)) finish()
      },
      (error) => {
        console.log("waitForDocument error:", error)
        finish()
      }
    )
  })
}

/**
 * 讀取 Storage 的檔案內容與下載網址（網址帶有 token，LINE 可直接取用）
 */
export async function getStorageFile(
  path: string
): Promise<{ data: Buffer; url: string }> {
  const fileRef = ref(getStorage(), path)
  const [data, url] = await Promise.all([
    getBytes(fileRef),
    getDownloadURL(fileRef),
  ])
  return { data: Buffer.from(data), url }
}

/**
 * 取得交談紀錄
 */
export async function getLinebotMessageCollection(
  col: string,
  limitNumber: number
): Promise<any[]> {
  try {
    const querySnapshot = await getDocs(
      query(
        collection(db, col),
        orderBy("createdAt", "desc"),
        limit(limitNumber)
      )
    )
    const array: object[] = []
    querySnapshot.forEach((doc) => {
      if (doc.data()) {
        array.push(doc.data())
      } else {
        throw "no-such-document"
      }
    })

    return array
  } catch (error: any) {
    console.log("error:", error)
    return []
  }
}
