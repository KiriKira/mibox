package main

import (
	"context"
	"flag"
	"fmt"
	"io"
	"os"
	"os/signal"
	"path/filepath"
	"runtime"
	"runtime/debug"
	"sort"
	"strings"
	"syscall"
	"time"

	"github.com/sagernet/sing-box"
	C "github.com/sagernet/sing-box/constant"
	"github.com/sagernet/sing-box/experimental/deprecated"
	"github.com/sagernet/sing-box/include"
	"github.com/sagernet/sing-box/log"
	"github.com/sagernet/sing-box/option"
	"github.com/sagernet/sing/common"
	E "github.com/sagernet/sing/common/exceptions"
	"github.com/sagernet/sing/common/json"
	"github.com/sagernet/sing/common/json/badjson"
	"github.com/sagernet/sing/service"
	"github.com/sagernet/sing/service/filemanager"
)

type multiFlag []string

func (m *multiFlag) String() string { return strings.Join(*m, ",") }
func (m *multiFlag) Set(v string) error {
	*m = append(*m, v)
	return nil
}

var (
	globalCtx         context.Context
	configPaths       multiFlag
	configDirectories multiFlag
	workingDir        string
	disableColor      bool
)

func main() {
	args := os.Args[1:]
	if len(args) == 0 {
		printUsage()
		os.Exit(1)
	}

	// Support both `sing-box run -c ...` and `sing-box -D ... run -c ...`
	var subcmd string
	var rest []string
	var preFlags []string
	for i := 0; i < len(args); i++ {
		a := args[i]
		if a == "run" || a == "check" || a == "version" || a == "ebpf-status" || a == "-h" || a == "--help" || a == "help" {
			subcmd = a
			rest = append(preFlags, args[i+1:]...)
			break
		}
		preFlags = append(preFlags, a)
	}
	if subcmd == "" || subcmd == "-h" || subcmd == "--help" || subcmd == "help" {
		printUsage()
		if subcmd == "" {
			os.Exit(1)
		}
		return
	}

	if subcmd == "version" {
		fs := flag.NewFlagSet("version", flag.ExitOnError)
		nameOnly := fs.Bool("n", false, "print version name only")
		_ = fs.Parse(rest)
		printVersion(*nameOnly)
		return
	}

	if subcmd == "ebpf-status" {
		if err := runEBPFStatus(rest); err != nil {
			log.Fatal(err)
		}
		return
	}

	fs := flag.NewFlagSet(subcmd, flag.ExitOnError)
	fs.Var(&configPaths, "c", "configuration file path")
	fs.Var(&configPaths, "config", "configuration file path")
	fs.Var(&configDirectories, "C", "configuration directory path")
	fs.Var(&configDirectories, "config-directory", "configuration directory path")
	fs.StringVar(&workingDir, "D", "", "working directory")
	fs.StringVar(&workingDir, "directory", "", "working directory")
	fs.BoolVar(&disableColor, "disable-color", false, "disable color output")
	_ = fs.Parse(rest)

	initContext()

	switch subcmd {
	case "check":
		if err := checkConfig(); err != nil {
			log.Fatal(err)
		}
	case "run":
		if err := runService(); err != nil {
			log.Fatal(err)
		}
	default:
		printUsage()
		os.Exit(1)
	}
}

func printUsage() {
	fmt.Fprintf(os.Stderr, "mi-singbox (custom trimmed sing-box %s for Xiaomi BE6500 Pro)\n\n", C.Version)
	fmt.Fprintln(os.Stderr, "Usage:")
	fmt.Fprintln(os.Stderr, "  sing-box run         [-D dir] [-c file] [-C dir] [--disable-color]")
	fmt.Fprintln(os.Stderr, "  sing-box check       [-D dir] [-c file] [-C dir]")
	fmt.Fprintln(os.Stderr, "  sing-box ebpf-status [--mode shared|local|all] [--shared-data-plane packet_rewrite|socket_assign] [--interface br-lan] [--ipv6=false] [--json]")
	fmt.Fprintln(os.Stderr, "  sing-box version     [-n]")
}

func printVersion(nameOnly bool) {
	if nameOnly {
		os.Stdout.WriteString(C.Version + "\n")
		return
	}
	var b strings.Builder
	b.WriteString("sing-box version " + C.Version + " (mi-singbox)\n\n")
	b.WriteString("Environment: " + runtime.Version() + " " + runtime.GOOS + "/" + runtime.GOARCH + "\n")
	if info, ok := debug.ReadBuildInfo(); ok {
		for _, s := range info.Settings {
			switch s.Key {
			case "-tags":
				if s.Value != "" {
					b.WriteString("Tags: " + s.Value + "\n")
				}
			case "vcs.revision":
				if s.Value != "" {
					b.WriteString("Revision: " + s.Value + "\n")
				}
			}
		}
	}
	if C.CGO_ENABLED {
		b.WriteString("CGO: enabled\n")
	} else {
		b.WriteString("CGO: disabled\n")
	}
	os.Stdout.WriteString(b.String())
}

func initContext() {
	globalCtx = context.Background()
	if disableColor {
		logFactory := log.NewDefaultFactory(context.Background(), log.Formatter{BaseTime: time.Now(), DisableColors: true}, os.Stderr, "", nil, false)
		common.Must(logFactory.Start())
		log.SetStdLogger(logFactory.Logger())
	}
	if workingDir != "" {
		if _, err := os.Stat(workingDir); err != nil {
			_ = filemanager.MkdirAll(globalCtx, workingDir, 0o755)
		}
		if err := os.Chdir(workingDir); err != nil {
			log.Fatal(err)
		}
	}
	if len(configPaths) == 0 && len(configDirectories) == 0 {
		configPaths = append(configPaths, "config.json")
	}
	globalCtx = include.Context(service.ContextWith(globalCtx, deprecated.NewStderrManager(log.StdLogger())))
}

type optionsEntry struct {
	path    string
	options option.Options
}

func readConfigAt(path string) (*optionsEntry, error) {
	var (
		content []byte
		err     error
	)
	if path == "stdin" {
		content, err = io.ReadAll(os.Stdin)
	} else {
		content, err = os.ReadFile(path)
	}
	if err != nil {
		return nil, E.Cause(err, "read config at ", path)
	}
	opts, err := json.UnmarshalExtendedContext[option.Options](globalCtx, content)
	if err != nil {
		return nil, E.Cause(err, "decode config at ", path)
	}
	return &optionsEntry{path: path, options: opts}, nil
}

func readConfigAndMerge() (option.Options, error) {
	var list []*optionsEntry
	for _, p := range configPaths {
		entry, err := readConfigAt(p)
		if err != nil {
			return option.Options{}, err
		}
		list = append(list, entry)
	}
	for _, dir := range configDirectories {
		entries, err := os.ReadDir(dir)
		if err != nil {
			return option.Options{}, E.Cause(err, "read config directory at ", dir)
		}
		for _, entry := range entries {
			if !strings.HasSuffix(entry.Name(), ".json") || entry.IsDir() {
				continue
			}
			oe, err := readConfigAt(filepath.Join(dir, entry.Name()))
			if err != nil {
				return option.Options{}, err
			}
			list = append(list, oe)
		}
	}
	sort.Slice(list, func(i, j int) bool { return list[i].path < list[j].path })
	if len(list) == 0 {
		return option.Options{}, E.New("no configuration files found")
	}
	if len(list) == 1 {
		return list[0].options, nil
	}
	var (
		merged json.RawMessage
		err    error
	)
	for _, entry := range list {
		merged, err = badjson.MergeJSON(globalCtx, entry.options.RawMessage, merged, false)
		if err != nil {
			return option.Options{}, E.Cause(err, "merge config at ", entry.path)
		}
	}
	var opts option.Options
	if err := opts.UnmarshalJSONContext(globalCtx, merged); err != nil {
		return option.Options{}, E.Cause(err, "unmarshal merged config")
	}
	return opts, nil
}

func checkConfig() error {
	opts, err := readConfigAndMerge()
	if err != nil {
		return err
	}
	ctx, cancel := context.WithCancel(service.ExtendContext(globalCtx))
	instance, err := box.New(box.Options{
		Context: ctx,
		Options: opts,
	})
	if err == nil {
		_ = instance.Close()
	}
	cancel()
	return err
}

func createInstance(opts option.Options) (*box.Box, context.CancelFunc, error) {
	if disableColor {
		if opts.Log == nil {
			opts.Log = &option.LogOptions{}
		}
		opts.Log.DisableColor = true
	}
	ctx, cancel := context.WithCancel(service.ExtendContext(globalCtx))
	instance, err := box.New(box.Options{
		Context: ctx,
		Options: opts,
	})
	if err != nil {
		cancel()
		return nil, nil, E.Cause(err, "create service")
	}

	osSignals := make(chan os.Signal, 1)
	signal.Notify(osSignals, os.Interrupt, syscall.SIGTERM, syscall.SIGHUP)
	defer func() {
		signal.Stop(osSignals)
		close(osSignals)
	}()
	startCtx, finishStart := context.WithCancel(context.Background())
	go func() {
		if _, loaded := <-osSignals; loaded {
			cancel()
			closeMonitor(startCtx)
		}
	}()
	err = instance.Start()
	finishStart()
	if err != nil {
		cancel()
		return nil, nil, E.Cause(err, "start service")
	}
	return instance, cancel, nil
}

func runService() error {
	opts, err := readConfigAndMerge()
	if err != nil {
		return err
	}
	osSignals := make(chan os.Signal, 1)
	signal.Notify(osSignals, os.Interrupt, syscall.SIGTERM, syscall.SIGHUP)
	defer signal.Stop(osSignals)

	for {
		instance, cancel, createErr := createInstance(opts)
		if createErr != nil {
			return createErr
		}
		debug.FreeOSMemory()
		for {
			sig := <-osSignals
			if sig == syscall.SIGHUP {
				if err := checkConfig(); err != nil {
					log.Error(E.Cause(err, "reload service skipped (invalid config)"))
					continue
				}
				log.Info("configuration validated, reloading service...")
			}
			cancel()
			closeCtx, closed := context.WithCancel(context.Background())
			go closeMonitor(closeCtx)
			err = instance.Close()
			closed()
			if sig != syscall.SIGHUP {
				if err != nil {
					log.Error(E.Cause(err, "sing-box did not close properly"))
				}
				return nil
			}
			break
		}
		opts, err = readConfigAndMerge()
		if err != nil {
			return err
		}
	}
}

func closeMonitor(ctx context.Context) {
	time.Sleep(C.FatalStopTimeout)
	select {
	case <-ctx.Done():
		return
	default:
	}
	log.Fatal("sing-box did not close!")
}
