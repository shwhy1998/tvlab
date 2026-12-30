package server

import (
	"archive/zip"
	"bytes"
	"encoding/binary"
	"encoding/json"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"testing"
	"unicode/utf16"
)

func buildTestAXML(versionName string, useUTF8 bool) []byte {
	stringsTable := []string{"versionName", "manifest", versionName}
	poolChunk := buildStringPoolChunk(stringsTable, useUTF8)

	// Resource map mapping pool index 0 ("versionName") -> 0x0101021c.
	resMap := make([]byte, 12)
	binary.LittleEndian.PutUint16(resMap[0:2], axmlChunkResourceMap)
	binary.LittleEndian.PutUint16(resMap[2:4], 8)
	binary.LittleEndian.PutUint32(resMap[4:8], 12)
	binary.LittleEndian.PutUint32(resMap[8:12], androidResVersionName)

	// Start element <manifest versionName="...">.
	// 16-byte chunk header + 20-byte attrExt + 20-byte single attribute = 56 bytes.
	elem := make([]byte, 56)
	binary.LittleEndian.PutUint16(elem[0:2], axmlChunkStartElement)
	binary.LittleEndian.PutUint16(elem[2:4], 16)
	binary.LittleEndian.PutUint32(elem[4:8], 56)
	// ns = -1, name = 1 ("manifest")
	binary.LittleEndian.PutUint32(elem[16:20], 0xffffffff)
	binary.LittleEndian.PutUint32(elem[20:24], 1)
	// attrStart = 20, attrSize = 20, attrCount = 1
	binary.LittleEndian.PutUint16(elem[24:26], 20)
	binary.LittleEndian.PutUint16(elem[26:28], 20)
	binary.LittleEndian.PutUint16(elem[28:30], 1)
	// attribute[0]: ns = -1, name = 0 ("versionName"), rawValue = 2, type = STRING(3), data = 2
	binary.LittleEndian.PutUint32(elem[36:40], 0xffffffff)
	binary.LittleEndian.PutUint32(elem[40:44], 0)
	binary.LittleEndian.PutUint32(elem[44:48], 2)
	binary.LittleEndian.PutUint16(elem[48:50], 8)
	elem[50] = 0
	elem[51] = axmlResTypeString
	binary.LittleEndian.PutUint32(elem[52:56], 2)

	total := 8 + len(poolChunk) + len(resMap) + len(elem)
	out := make([]byte, 8, total)
	binary.LittleEndian.PutUint16(out[0:2], axmlChunkXML)
	binary.LittleEndian.PutUint16(out[2:4], 8)
	binary.LittleEndian.PutUint32(out[4:8], uint32(total))
	out = append(out, poolChunk...)
	out = append(out, resMap...)
	out = append(out, elem...)
	return out
}

func buildStringPoolChunk(strs []string, useUTF8 bool) []byte {
	hdrSize := 28
	offsets := make([]byte, len(strs)*4)
	var data bytes.Buffer
	for i, s := range strs {
		binary.LittleEndian.PutUint32(offsets[i*4:i*4+4], uint32(data.Len()))
		if useUTF8 {
			u16Len := len(utf16.Encode([]rune(s)))
			writeLenUTF8(&data, u16Len)
			writeLenUTF8(&data, len(s))
			data.WriteString(s)
			data.WriteByte(0)
		} else {
			u16 := utf16.Encode([]rune(s))
			writeLenUTF16(&data, len(u16))
			for _, ch := range u16 {
				var b [2]byte
				binary.LittleEndian.PutUint16(b[:], ch)
				data.Write(b[:])
			}
			data.Write([]byte{0, 0})
		}
	}
	for data.Len()%4 != 0 {
		data.WriteByte(0)
	}
	stringsStart := hdrSize + len(offsets)
	total := stringsStart + data.Len()
	out := make([]byte, hdrSize)
	binary.LittleEndian.PutUint16(out[0:2], axmlChunkStringPool)
	binary.LittleEndian.PutUint16(out[2:4], uint16(hdrSize))
	binary.LittleEndian.PutUint32(out[4:8], uint32(total))
	binary.LittleEndian.PutUint32(out[8:12], uint32(len(strs)))
	if useUTF8 {
		binary.LittleEndian.PutUint32(out[16:20], axmlStringPoolUTF8Flag)
	}
	binary.LittleEndian.PutUint32(out[20:24], uint32(stringsStart))
	out = append(out, offsets...)
	out = append(out, data.Bytes()...)
	return out
}

func writeLenUTF8(buf *bytes.Buffer, n int) {
	if n >= 0x80 {
		buf.WriteByte(byte(0x80 | (n >> 8)))
		buf.WriteByte(byte(n & 0xff))
		return
	}
	buf.WriteByte(byte(n))
}

func writeLenUTF16(buf *bytes.Buffer, n int) {
	var b [2]byte
	if n >= 0x8000 {
		binary.LittleEndian.PutUint16(b[:], uint16(0x8000|(n>>16)))
		buf.Write(b[:])
		binary.LittleEndian.PutUint16(b[:], uint16(n&0xffff))
		buf.Write(b[:])
		return
	}
	binary.LittleEndian.PutUint16(b[:], uint16(n))
	buf.Write(b[:])
}

func buildTestAPK(t *testing.T, manifest []byte, includeManifest bool) []byte {
	t.Helper()
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	if includeManifest {
		w, err := zw.Create("AndroidManifest.xml")
		if err != nil {
			t.Fatalf("create manifest entry: %v", err)
		}
		if _, err := w.Write(manifest); err != nil {
			t.Fatalf("write manifest entry: %v", err)
		}
	} else {
		w, err := zw.Create("classes.dex")
		if err != nil {
			t.Fatalf("create dummy entry: %v", err)
		}
		_, _ = w.Write([]byte("dex"))
	}
	if err := zw.Close(); err != nil {
		t.Fatalf("close zip: %v", err)
	}
	return buf.Bytes()
}

func TestExtractVersionFromAPK_UTF16(t *testing.T) {
	apk1 := buildTestAPK(t, buildTestAXML("1.0.5", false), true)
	if got := extractVersionFromAPK(apk1); got != "1.0.5" {
		t.Fatalf("expected 1.0.5, got %q", got)
	}
	apk2 := buildTestAPK(t, buildTestAXML("v1.2.3", false), true)
	if got := extractVersionFromAPK(apk2); got != "1.2.3" {
		t.Fatalf("expected 1.2.3, got %q", got)
	}
}

func TestExtractVersionFromAPK_UTF8(t *testing.T) {
	apk := buildTestAPK(t, buildTestAXML("2.3.4", true), true)
	if got := extractVersionFromAPK(apk); got != "2.3.4" {
		t.Fatalf("expected 2.3.4, got %q", got)
	}
}

func TestExtractVersionFromAPK_InvalidInputs(t *testing.T) {
	cases := []struct {
		name string
		data []byte
	}{
		{"empty", nil},
		{"corrupt_zip", []byte("PK\x03\x04not-a-real-zip")},
		{"missing_manifest", buildTestAPK(t, nil, false)},
		{"truncated_axml", buildTestAPK(t, []byte{0x03, 0x00, 0x08, 0x00, 0x10}, true)},
	}
	for _, tc := range cases {
		if got := extractVersionFromAPK(tc.data); got != "" {
			t.Fatalf("%s: expected empty version, got %q", tc.name, got)
		}
	}
}

func TestHandleUploadAPKUsesManifestVersionOverServerVersion(t *testing.T) {
	app, err := NewApp(t.TempDir(), 9898, "", "1.0.4")
	if err != nil {
		t.Fatalf("NewApp failed: %v", err)
	}
	apkBytes := buildTestAPK(t, buildTestAXML("1.0.5", false), true)

	var body bytes.Buffer
	mw := multipart.NewWriter(&body)
	fw, err := mw.CreateFormFile("file", "TVLab-TV.apk")
	if err != nil {
		t.Fatalf("CreateFormFile: %v", err)
	}
	if _, err := fw.Write(apkBytes); err != nil {
		t.Fatalf("Write apk bytes: %v", err)
	}
	if err := mw.Close(); err != nil {
		t.Fatalf("Close multipart writer: %v", err)
	}

	req := httptest.NewRequest(http.MethodPost, GatewayPrefix+"/api/apk/upload", &body)
	req.Header.Set("Content-Type", mw.FormDataContentType())
	req.Header.Set("X-Trim-Userid", "1000")
	req.Header.Set("X-Trim-Isadmin", "true")

	rec := httptest.NewRecorder()
	app.GatewayHandler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d: %s", rec.Code, rec.Body.String())
	}
	var resp struct {
		APK HostedAPK `json:"apk"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	if resp.APK.Version != "1.0.5" {
		t.Fatalf("expected uploaded APK version 1.0.5 from manifest, got %q", resp.APK.Version)
	}
}

func TestExtractVersionFromRealBuiltAPK(t *testing.T) {
	const path = "../../tvplayer/app/build/outputs/apk/release/app-release-unsigned.apk"
	data, err := os.ReadFile(path)
	if err != nil {
		t.Skipf("real built APK not present locally (%v); skipping", err)
	}
	if got := extractVersionFromAPK(data); got != "1.0.5" {
		t.Fatalf("expected 1.0.5 from real built APK, got %q", got)
	}
}
