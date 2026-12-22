package trafficstats

import (
	"fmt"
	"io"
	"net/http"
	"path"
	"strings"
)

// UIHandler serves the bundled dashboard. Files under assets/ carry a content hash in
// their name, so browsers keep them forever; everything else is revalidated. Precompressed
// "<file>.gz" siblings are sent as-is, so the router never compresses at request time.
func UIHandler(root http.FileSystem) http.Handler {
	fallback := http.FileServer(root)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		name := path.Clean("/" + r.URL.Path)
		if strings.HasSuffix(r.URL.Path, "/") || name == "/" {
			name = path.Join(name, "index.html")
		}
		header := w.Header()
		if !strings.HasPrefix(name, "/assets/") {
			header.Set("Cache-Control", "no-cache")
		}
		file, err := root.Open(name)
		if err != nil {
			fallback.ServeHTTP(w, r)
			return
		}
		defer file.Close()
		info, err := file.Stat()
		if err != nil || info.IsDir() || strings.HasSuffix(name, ".gz") {
			fallback.ServeHTTP(w, r)
			return
		}
		if strings.HasPrefix(name, "/assets/") {
			header.Set("Cache-Control", "public, max-age=31536000, immutable")
		}
		// Router clocks jump at boot, so modification times alone cannot tell whether a
		// cached copy is stale. An ETag takes precedence over If-Modified-Since.
		etag := fmt.Sprintf("%x-%x", info.ModTime().UnixNano(), info.Size())
		var content io.ReadSeeker = file
		if zipped, zipErr := root.Open(name + ".gz"); zipErr == nil {
			defer zipped.Close()
			header.Add("Vary", "Accept-Encoding")
			if contentType := typeByName(name); contentType != "" && acceptsGzip(r) {
				header.Set("Content-Type", contentType)
				header.Set("Content-Encoding", "gzip")
				content = zipped
				etag += "-gz"
			}
		}
		header.Set("ETag", `"`+etag+`"`)
		http.ServeContent(w, r, name, info.ModTime(), content)
	})
}

// typeByName avoids mime.TypeByExtension: stripped-down firmware ships no mime database,
// and sniffing would see gzip bytes.
func typeByName(name string) string {
	switch path.Ext(name) {
	case ".html":
		return "text/html; charset=utf-8"
	case ".js":
		return "text/javascript; charset=utf-8"
	case ".css":
		return "text/css; charset=utf-8"
	case ".svg":
		return "image/svg+xml"
	}
	return ""
}

func acceptsGzip(r *http.Request) bool {
	for _, part := range strings.Split(r.Header.Get("Accept-Encoding"), ",") {
		coding, params, _ := strings.Cut(strings.TrimSpace(part), ";")
		if strings.EqualFold(strings.TrimSpace(coding), "gzip") {
			return strings.ReplaceAll(params, " ", "") != "q=0"
		}
	}
	return false
}
