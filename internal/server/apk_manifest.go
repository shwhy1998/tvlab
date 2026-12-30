package server

import (
	"archive/zip"
	"bytes"
	"encoding/binary"
	"io"
	"strings"
	"unicode/utf16"
)

const (
	axmlChunkXML           = 0x0003
	axmlChunkStringPool    = 0x0001
	axmlChunkResourceMap   = 0x0180
	axmlChunkStartElement  = 0x0102
	axmlStringPoolUTF8Flag = 1 << 8
	axmlResTypeString      = 0x03
	androidResVersionName  = 0x0101021c

	maxAPKManifestBytes = 2 << 20 // 2 MiB guard against zip bombs
	maxAXMLStringCount  = 100000
)

// extractVersionFromAPK reads android:versionName directly from the binary
// AndroidManifest.xml inside an APK archive using only the Go standard library.
func extractVersionFromAPK(apkData []byte) string {
	if len(apkData) == 0 {
		return ""
	}
	zr, err := zip.NewReader(bytes.NewReader(apkData), int64(len(apkData)))
	if err != nil {
		return ""
	}
	for _, f := range zr.File {
		if f.Name != "AndroidManifest.xml" {
			continue
		}
		if f.UncompressedSize64 > maxAPKManifestBytes {
			return ""
		}
		rc, err := f.Open()
		if err != nil {
			return ""
		}
		raw, readErr := io.ReadAll(io.LimitReader(rc, maxAPKManifestBytes+1))
		_ = rc.Close()
		if readErr != nil || len(raw) == 0 || len(raw) > maxAPKManifestBytes {
			return ""
		}
		return parseManifestVersionName(raw)
	}
	return ""
}

func parseManifestVersionName(data []byte) string {
	if len(data) < 8 {
		return ""
	}
	rootType := binary.LittleEndian.Uint16(data[0:2])
	rootHdr := int(binary.LittleEndian.Uint16(data[2:4]))
	rootSize := int(binary.LittleEndian.Uint32(data[4:8]))
	if rootType != axmlChunkXML || rootHdr < 8 || rootHdr > len(data) {
		return ""
	}
	limit := len(data)
	if rootSize >= rootHdr && rootSize < limit {
		limit = rootSize
	}

	var pool []string
	var resIDs []uint32

	for pos := rootHdr; pos+8 <= limit; {
		ct := binary.LittleEndian.Uint16(data[pos : pos+2])
		ch := int(binary.LittleEndian.Uint16(data[pos+2 : pos+4]))
		cs := int(binary.LittleEndian.Uint32(data[pos+4 : pos+8]))
		if ch < 8 || cs < ch || pos+cs > limit {
			break
		}
		chunkEnd := pos + cs

		switch ct {
		case axmlChunkStringPool:
			if cs >= 28 {
				parsed, ok := parseAXMLStringPool(data[pos:chunkEnd], ch)
				if ok {
					pool = parsed
				}
			}
		case axmlChunkResourceMap:
			body := data[pos+ch : chunkEnd]
			count := len(body) / 4
			resIDs = make([]uint32, count)
			for i := 0; i < count; i++ {
				resIDs[i] = binary.LittleEndian.Uint32(body[i*4 : i*4+4])
			}
		case axmlChunkStartElement:
			body := data[pos+ch : chunkEnd]
			if len(body) < 20 {
				break
			}
			elemNameIdx := binary.LittleEndian.Uint32(body[4:8])
			elemName := axmlPoolString(pool, elemNameIdx)
			if elemName != "manifest" {
				break
			}
			attrStart := int(binary.LittleEndian.Uint16(body[8:10]))
			attrSize := int(binary.LittleEndian.Uint16(body[10:12]))
			attrCount := int(binary.LittleEndian.Uint16(body[12:14]))
			if attrSize < 20 || attrStart < 20 {
				break
			}
			for i := 0; i < attrCount; i++ {
				off := attrStart + i*attrSize
				if off+20 > len(body) {
					break
				}
				attrNameIdx := binary.LittleEndian.Uint32(body[off+4 : off+8])
				rawValIdx := binary.LittleEndian.Uint32(body[off+8 : off+12])
				valType := body[off+15]
				valData := binary.LittleEndian.Uint32(body[off+16 : off+20])

				isVersionName := false
				if int(attrNameIdx) < len(resIDs) && resIDs[attrNameIdx] == androidResVersionName {
					isVersionName = true
				} else if axmlPoolString(pool, attrNameIdx) == "versionName" {
					isVersionName = true
				}
				if !isVersionName {
					continue
				}

				val := ""
				if valType == axmlResTypeString {
					val = axmlPoolString(pool, valData)
				}
				if val == "" {
					val = axmlPoolString(pool, rawValIdx)
				}
				val = strings.TrimSpace(val)
				val = strings.TrimPrefix(strings.TrimPrefix(val, "v"), "V")
				if val != "" {
					return val
				}
			}
			return ""
		}

		pos = chunkEnd
	}
	return ""
}

func parseAXMLStringPool(chunk []byte, hdrSize int) ([]string, bool) {
	if len(chunk) < 28 || hdrSize < 28 || hdrSize > len(chunk) {
		return nil, false
	}
	stringCount := int(binary.LittleEndian.Uint32(chunk[8:12]))
	flags := binary.LittleEndian.Uint32(chunk[16:20])
	stringsStart := int(binary.LittleEndian.Uint32(chunk[20:24]))
	if stringCount < 0 || stringCount > maxAXMLStringCount {
		return nil, false
	}
	if stringsStart < hdrSize || stringsStart > len(chunk) {
		return nil, false
	}
	if hdrSize+stringCount*4 > stringsStart {
		return nil, false
	}
	isUTF8 := (flags & axmlStringPoolUTF8Flag) != 0
	pool := make([]string, stringCount)
	for i := 0; i < stringCount; i++ {
		relOff := int(binary.LittleEndian.Uint32(chunk[hdrSize+i*4 : hdrSize+i*4+4]))
		sPos := stringsStart + relOff
		if relOff < 0 || sPos >= len(chunk) {
			return nil, false
		}
		if isUTF8 {
			// Skip UTF-16 length prefix (1 or 2 bytes).
			if chunk[sPos]&0x80 != 0 {
				sPos += 2
			} else {
				sPos++
			}
			if sPos >= len(chunk) {
				return nil, false
			}
			byteLen := int(chunk[sPos])
			sPos++
			if byteLen&0x80 != 0 {
				if sPos >= len(chunk) {
					return nil, false
				}
				byteLen = ((byteLen & 0x7f) << 8) | int(chunk[sPos])
				sPos++
			}
			if sPos+byteLen > len(chunk) {
				return nil, false
			}
			pool[i] = string(chunk[sPos : sPos+byteLen])
		} else {
			if sPos+2 > len(chunk) {
				return nil, false
			}
			charLen := int(binary.LittleEndian.Uint16(chunk[sPos : sPos+2]))
			sPos += 2
			if charLen&0x8000 != 0 {
				if sPos+2 > len(chunk) {
					return nil, false
				}
				charLen = ((charLen & 0x7fff) << 16) | int(binary.LittleEndian.Uint16(chunk[sPos:sPos+2]))
				sPos += 2
			}
			byteLen := charLen * 2
			if byteLen < 0 || sPos+byteLen > len(chunk) {
				return nil, false
			}
			u16 := make([]uint16, charLen)
			for j := 0; j < charLen; j++ {
				u16[j] = binary.LittleEndian.Uint16(chunk[sPos+j*2 : sPos+j*2+2])
			}
			pool[i] = string(utf16.Decode(u16))
		}
	}
	return pool, true
}

func axmlPoolString(pool []string, idx uint32) string {
	if int(idx) < 0 || int(idx) >= len(pool) {
		return ""
	}
	return pool[idx]
}
